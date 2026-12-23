import { eq } from 'drizzle-orm'
import { openText, sealText } from '../auth/crypto.js'
import type { Db } from '../db/client.js'
import { settings } from '../db/schema.js'
import { type TmdbClient, TmdbRequestError, createTmdbClient, parseTmdbCredential } from '../halo/core/people/tmdb.js'
import type { Logger } from '../log.js'

/** Kept in the settings table but outside SETTINGS, so the settings API can neither read nor write it. */
const KEY_ROW = 'internal.tmdbKey'
const KEY_PURPOSE = 'tmdb-key'
/** Searched once to try a pasted key. Who it finds doesn't matter, only that TMDB answers. */
const TRIAL_SEARCH = 'Tom Hanks'

export type TmdbKeyStatus = 'none' | 'working' | 'refused'

/** Why a pasted key was not kept, in words for the owner. */
export class TmdbKeyError extends Error {}

interface StoredKey {
  value: string
  /** TMDB turned the key down after it was saved, so it was deleted or replaced there. */
  refused: boolean
}

interface TmdbKeyDeps {
  db: Db
  secret: Buffer
  log: Logger
  fetch: typeof fetch
}

/**
 * The owner's own TMDB key, which people search and link lookups in Halo run
 * on. It is sealed under the server secret and never sent back.
 */
export class TmdbKey {
  /** Kept while the key stays the same, because it remembers TMDB's recent answers. */
  private active: { value: string; client: TmdbClient } | null = null

  constructor(private readonly deps: TmdbKeyDeps) {}

  status(): TmdbKeyStatus {
    const stored = this.stored()
    if (!stored) return 'none'
    return stored.refused ? 'refused' : 'working'
  }

  /** What to ask TMDB with, or null without a working key. */
  client(): TmdbClient | null {
    const stored = this.stored()
    if (!stored || stored.refused) return null

    if (this.active?.value !== stored.value) {
      const client = this.clientFor(stored.value, () => this.markRefused(stored.value))
      if (!client) return null
      this.active = { value: stored.value, client }
    }
    return this.active.client
  }

  /** Keeps a pasted key once TMDB has accepted it; until then the previous one stays. */
  async save(pasted: string): Promise<void> {
    const value = pasted.trim()
    const client = this.clientFor(value)
    if (!client) throw new TmdbKeyError("That isn't a TMDB key. Copy the API key or the read access token from your TMDB account.")

    try {
      await client.searchPeople(TRIAL_SEARCH)
    } catch (err) {
      const isRefused = err instanceof TmdbRequestError && err.status === 401
      if (isRefused) throw new TmdbKeyError('TMDB refused this key. Check it and try again.')
      this.deps.log.warn('TMDB key check failed', { error: err instanceof Error ? err.name : 'unknown' })
      throw new TmdbKeyError("Couldn't reach TMDB to check the key. Try again in a moment.")
    }
    this.store({ value, refused: false })
  }

  remove(): void {
    this.active = null
    this.deps.db.delete(settings).where(eq(settings.key, KEY_ROW)).run()
  }

  private clientFor(value: string, onRefused?: () => void): TmdbClient | null {
    const credential = parseTmdbCredential(value)
    return credential && createTmdbClient({ credential, fetch: this.deps.fetch, onRefused })
  }

  /** An answer to a key that has been replaced meanwhile says nothing about the new one. */
  private markRefused(value: string): void {
    if (this.stored()?.value !== value) return
    this.store({ value, refused: true })
    this.deps.log.warn('TMDB no longer accepts the saved key; people search is off')
  }

  private stored(): StoredKey | null {
    const row = this.deps.db.select().from(settings).where(eq(settings.key, KEY_ROW)).get()
    const opened = row && openText(this.deps.secret, KEY_PURPOSE, row.value)
    return opened ? (JSON.parse(opened) as StoredKey) : null
  }

  private store(key: StoredKey): void {
    const value = sealText(this.deps.secret, KEY_PURPOSE, JSON.stringify(key))
    this.deps.db
      .insert(settings)
      .values({ key: KEY_ROW, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } })
      .run()
  }
}
