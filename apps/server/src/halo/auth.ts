import { and, eq } from 'drizzle-orm'
import type { MiddlewareHandler } from 'hono'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { SsoService } from '../auth/sso.js'
import { getSetting } from '../config/settings.js'
import type { Db } from '../db/client.js'
import { userIdentities, users } from '../db/schema.js'

/**
 * Signing in to Halo with this server. Halo signs in to the owner's provider
 * itself (in the browser, with PKCE, as a public client) and sends the access
 * token it got as a bearer token. This server only checks that token: signed
 * by the provider's keys, issued by the provider members sign in with, meant
 * for the Halo client, and naming an account a member bound through an
 * invite, or the owner linked from the console. Nobody else gets in, and
 * nothing is matched on email.
 */

/** Scopes Halo asks the provider for. No groups: nobody is an administrator through Halo. */
export const HALO_SCOPES = ['openid', 'profile', 'email', 'offline_access']

/** The loopback address the Halo desktop app listens on for the provider's answer. */
export const HALO_REDIRECT_URI = 'http://127.0.0.1:17871/callback'

/**
 * Least time between fetches of the provider's keys for a token with an
 * unknown key id. Short, so a key rotation is picked up quickly; never zero,
 * because anyone can send a token with a made-up key id.
 */
const JWKS_COOLDOWN_MS = 5_000

export interface HaloUser {
  /** The users row; never sent to the app. */
  rowId: number
  /** What the app sees as the account id. */
  publicId: string
  name: string
  createdAt: number
}

export interface HaloAuthVariables {
  haloUser: HaloUser
}

/** What Halo needs to sign in, or null while Halo sign-in is not set up. */
export interface HaloSignIn {
  issuer: string
  clientId: string
  jwksUri: string
}

export class HaloAuth {
  private keys: { uri: string; getKey: JWTVerifyGetKey } | null = null

  constructor(private readonly deps: { db: Db; sso: SsoService; now: () => Date; getKey?: JWTVerifyGetKey }) {}

  /** The provider's issuer and key address from its discovery document, with the Halo client id. */
  async signIn(): Promise<HaloSignIn | null> {
    const { db, sso } = this.deps
    const clientId = getSetting(db, 'haloClientId')
    if (!clientId || !sso.ready()) return null
    const metadata = (await sso.configuration()).serverMetadata()
    if (!metadata.jwks_uri) return null
    return { issuer: metadata.issuer, clientId, jwksUri: metadata.jwks_uri }
  }

  private keySource(jwksUri: string): JWTVerifyGetKey {
    if (this.deps.getKey) return this.deps.getKey
    if (this.keys?.uri !== jwksUri) {
      this.keys = { uri: jwksUri, getKey: createRemoteJWKSet(new URL(jwksUri), { cooldownDuration: JWKS_COOLDOWN_MS }) }
    }
    return this.keys.getKey
  }

  /** The member or owner a bearer token belongs to, or null for any token that does not pass every check. */
  async verify(token: string): Promise<HaloUser | null> {
    let signIn: HaloSignIn | null
    try {
      signIn = await this.signIn()
    } catch {
      return null
    }
    if (!signIn) return null
    let subject: string
    try {
      const { payload } = await jwtVerify(token, this.keySource(signIn.jwksUri), {
        issuer: signIn.issuer,
        audience: signIn.clientId,
        algorithms: ['RS256', 'ES256', 'PS256', 'EdDSA'],
        clockTolerance: 5,
      })
      if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null
      subject = payload.sub
    } catch {
      return null
    }
    const row = this.deps.db
      .select({ user: users })
      .from(userIdentities)
      .innerJoin(users, eq(users.id, userIdentities.userId))
      .where(and(eq(userIdentities.issuer, signIn.issuer), eq(userIdentities.subject, subject)))
      .get()
    if (!row || (row.user.role !== 'member' && row.user.role !== 'owner')) return null
    return { rowId: row.user.id, publicId: row.user.publicId, name: row.user.name, createdAt: row.user.createdAt.getTime() }
  }

  /** Rejects requests without a valid token with Halo's own 401 answer. */
  middleware(): MiddlewareHandler<{ Variables: HaloAuthVariables }> {
    return async (c, next) => {
      const header = c.req.header('authorization')
      const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null
      const user = token ? await this.verify(token) : null
      if (!user) return c.json({ error: 'unauthorized' }, 401)
      const now = this.deps.now()
      if (now.getTime() - (this.lastSeen.get(user.rowId) ?? 0) >= 60_000) {
        this.lastSeen.set(user.rowId, now.getTime())
        this.deps.db.update(users).set({ lastActiveAt: now }).where(eq(users.id, user.rowId)).run()
      }
      c.set('haloUser', user)
      await next()
    }
  }

  /** When each member was last marked active, so a busy app writes that at most once a minute. */
  private lastSeen = new Map<number, number>()
}
