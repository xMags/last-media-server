import { and, eq, lt } from 'drizzle-orm'
import type { Adapter, AdapterPayload } from 'oidc-provider'
import type { Db } from '../db/client.js'
import { oidcPayloads } from '../db/schema.js'

/** Expired rows are swept at most this often, on the next write. */
const SWEEP_INTERVAL_MS = 60 * 1000
/** Long enough for any request already under way at a revocation to finish. */
const REVOKE_MEMORY_MS = 10 * 60 * 1000

/**
 * Storage for the sign-in library (oidc-provider), in the server's SQLite
 * database. One instance per model name (Session, Grant, AccessToken, ...).
 * The library decides what is stored and when; this only keeps it, finds it,
 * and forgets it when it expires.
 */
export class OidcStore {
  private lastSweep = 0
  /** When each account was last revoked; kept briefly, only to catch writes that were already under way. */
  private readonly revokedAt = new Map<string, number>()

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  adapter(kind: string): Adapter {
    const { db } = this
    const live = (row: typeof oidcPayloads.$inferSelect | undefined): AdapterPayload | undefined => {
      if (!row) return undefined
      if (row.expiresAt && row.expiresAt.getTime() <= this.now()) return undefined
      const payload = JSON.parse(row.payload) as AdapterPayload
      // The library expects `consumed` as a truthy marker on a used code or token.
      return row.consumedAt ? { ...payload, consumed: Math.floor(row.consumedAt.getTime() / 1000) } : payload
    }
    const byKindAnd = (column: typeof oidcPayloads.id | typeof oidcPayloads.uid | typeof oidcPayloads.userCode, value: string) =>
      live(db.select().from(oidcPayloads).where(and(eq(oidcPayloads.kind, kind), eq(column, value))).get())

    return {
      upsert: async (id, payload, expiresIn) => {
        const nowMs = this.now()
        if (this.outlivedRevocation(kind, payload)) return
        const row = {
          kind,
          id,
          payload: JSON.stringify(payload),
          grantId: payload.grantId ?? null,
          uid: payload.uid ?? null,
          userCode: payload.userCode ?? null,
          accountId: accountOf(kind, payload),
          expiresAt: expiresIn ? new Date(nowMs + expiresIn * 1000) : null,
          consumedAt: null,
        }
        db.insert(oidcPayloads)
          .values(row)
          .onConflictDoUpdate({ target: [oidcPayloads.kind, oidcPayloads.id], set: row })
          .run()
        this.sweep(nowMs)
      },
      find: async (id) => byKindAnd(oidcPayloads.id, id),
      findByUid: async (uid) => byKindAnd(oidcPayloads.uid, uid),
      findByUserCode: async (userCode) => byKindAnd(oidcPayloads.userCode, userCode),
      consume: async (id) => {
        db.update(oidcPayloads)
          .set({ consumedAt: new Date(this.now()) })
          .where(and(eq(oidcPayloads.kind, kind), eq(oidcPayloads.id, id)))
          .run()
      },
      destroy: async (id) => {
        db.delete(oidcPayloads).where(and(eq(oidcPayloads.kind, kind), eq(oidcPayloads.id, id))).run()
      },
      // Every kind: a grant's codes and tokens are stored under other model names.
      revokeByGrantId: async (grantId) => {
        db.delete(oidcPayloads).where(eq(oidcPayloads.grantId, grantId)).run()
      },
    }
  }

  /** Ends everything a person holds: signed-in browsers, grants, codes and tokens. */
  revokeAccount(publicId: string): void {
    const nowMs = this.now()
    this.revokedAt.set(publicId, nowMs)
    for (const [k, at] of this.revokedAt) if (nowMs - at > REVOKE_MEMORY_MS) this.revokedAt.delete(k)
    this.db.delete(oidcPayloads).where(eq(oidcPayloads.accountId, publicId)).run()
  }

  /**
   * Whether a write belongs to something a revocation already ended. A token
   * refresh or code exchange that loaded its grant just before a revocation can
   * save its new token just after it; such a token, or a grant saved again from
   * before the revocation, is dropped, so the client is left holding nothing usable.
   */
  private outlivedRevocation(kind: string, payload: AdapterPayload): boolean {
    if (kind === 'Grant') {
      const at = payload.accountId ? this.revokedAt.get(payload.accountId) : undefined
      return at !== undefined && typeof payload.iat === 'number' && payload.iat * 1000 + 1000 <= at
    }
    if (!payload.grantId) return false
    const grant = this.db.select({ id: oidcPayloads.id }).from(oidcPayloads).where(and(eq(oidcPayloads.kind, 'Grant'), eq(oidcPayloads.id, payload.grantId))).get()
    return !grant
  }

  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweep < SWEEP_INTERVAL_MS) return
    this.lastSweep = nowMs
    this.db.delete(oidcPayloads).where(lt(oidcPayloads.expiresAt, new Date(nowMs))).run()
  }
}

/**
 * Whose row it is, so a revocation finds it. A sign-in still under way (an Interaction)
 * names the person only inside: who just gave their password, or who the browser is
 * signed in as. Without that, one left half finished could be finished after a revocation.
 */
function accountOf(kind: string, payload: AdapterPayload): string | null {
  if (kind !== 'Interaction') return payload.accountId ?? null
  return payload.result?.login?.accountId ?? payload.session?.accountId ?? null
}
