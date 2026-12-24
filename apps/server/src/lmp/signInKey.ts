import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { generateKey, resolveKey } from '../auth/keys.js'
import { limitKey } from '../auth/passwordSignIn.js'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import { newPublicId } from '../auth/tokens.js'
import { type AppDeps, clientIp } from '../context.js'
import type { Db } from '../db/client.js'
import { accessKeys, oidcPayloads } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { LMP_CLIENT_ID } from '../oidc/service.js'

/**
 * Signing in to Last Music Player with this server. The Player signs in through
 * the server's sign-in service (src/oidc/) like Halo does, then spends that
 * sign-in token once, here, on an access key of its own. From then on it uses
 * the Provider API with that key exactly as with one made in the console.
 *
 * Each sign-in makes its own key, listed with the person's other keys as
 * "Last Music Player sign-in", so signing out on one PC (which deletes its key)
 * leaves the others. Changing the password ends them all (endPlayerSignIns).
 */

export const PLAYER_KEY_LABEL = 'Last Music Player sign-in'

/** Player sign-ins a person keeps, as many as the keys they may make in the console. */
const MAX_PLAYER_SIGN_INS = 25

/** Generous for a person signing in a few PCs; tight enough that a stolen token can't be ground through. */
const ATTEMPTS_PER_WINDOW = 20
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000

/**
 * Spends the sign-in token stored as `tokenId` and makes a key for `userId`, in
 * one transaction: two requests with the same token can't both get a key, and a
 * token a password change already revoked (its row deleted) gets nothing.
 * Returns the new key, or null when the token was already gone.
 */
export function spendTokenOnKey(db: Db, tokenId: string, userId: number, now: Date): string | null {
  return db.transaction((tx) => {
    const spent = tx
      .delete(oidcPayloads)
      .where(and(eq(oidcPayloads.kind, 'AccessToken'), eq(oidcPayloads.id, tokenId)))
      .run()
    if (spent.changes === 0) return null
    return makePlayerKey(tx, userId, now)
  })
}

/**
 * A new Player sign-in key for `userId`; the raw key is returned once and only its hash is
 * kept. Past the limit, the sign-in unused for longest ends, rather than refusing this one.
 */
export function makePlayerKey(db: Pick<Db, 'insert' | 'select' | 'delete'>, userId: number, now: Date): string {
  const fresh = generateKey()
  db.insert(accessKeys)
    .values({ publicId: newPublicId(), userId, label: PLAYER_KEY_LABEL, app: 'lmp', keyHash: fresh.hash, last4: fresh.last4, createdAt: now })
    .run()

  const lastActive = sql`coalesce(${accessKeys.lastUsedAt}, ${accessKeys.createdAt})`
  const signIns = db.select({ id: accessKeys.id }).from(accessKeys).where(playerSignInsOf(userId)).orderBy(desc(lastActive), desc(accessKeys.id)).all()
  const tooMany = signIns.slice(MAX_PLAYER_SIGN_INS).map((key) => key.id)
  if (tooMany.length) db.delete(accessKeys).where(inArray(accessKeys.id, tooMany)).run()
  return fresh.key
}

function playerSignInsOf(userId: number) {
  return and(eq(accessKeys.userId, userId), eq(accessKeys.app, 'lmp'), eq(accessKeys.label, PLAYER_KEY_LABEL))
}

/** Whether a key is one the Player signed in with (and so may delete when it signs out). */
export function isPlayerSignInKey(key: { app: string | null; label: string }): boolean {
  return key.app === 'lmp' && key.label === PLAYER_KEY_LABEL
}

/** Ends every Player sign-in of a person, for a password change. Keys made by hand in the console stay. */
export function endPlayerSignIns(db: Db, userId: number): void {
  db.delete(accessKeys).where(playerSignInsOf(userId)).run()
}

export function playerSignInRoutes(deps: AppDeps) {
  const { db } = deps
  const attempts = new FixedWindowLimiter(ATTEMPTS_PER_WINDOW, ATTEMPT_WINDOW_MS)
  const app = new Hono()

  const bearer = (header: string | undefined) => (header?.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '')

  /** Trades the Player's sign-in token for a new key. */
  app.post('/key', async (c) => {
    // Not an attempt, so not counted: any web page can make a browser send this much.
    const token = bearer(c.req.header('authorization'))
    if (!token) throw new ApiError(401, 'unauthorized', 'This sign-in has expired. Sign in again.')

    const ip = limitKey(clientIp(c, deps))
    // Checked and counted before any await, so a burst can't all slip under the limit.
    const wait = attempts.retryAfter(ip)
    if (wait > 0) throw new ApiError(429, 'too_many_attempts', 'Too many sign-ins. Try again later.', { 'Retry-After': String(wait) })
    attempts.hit(ip)
    const found = await deps.oidc.findClientToken(token, LMP_CLIENT_ID)
    if (!found) throw new ApiError(401, 'unauthorized', 'This sign-in has expired. Sign in again.')
    const key = spendTokenOnKey(db, found.tokenId, found.user.id, deps.now())
    if (!key) throw new ApiError(401, 'unauthorized', 'This sign-in has expired. Sign in again.')
    attempts.undo(ip)
    deps.log.info('Last Music Player signed in', { user: found.user.name })
    // `access_token` is the account API's name for it (lmp/account.ts); `key` is kept for older Players.
    return c.json({ key, access_token: key, token_type: 'Bearer', name: found.user.name }, 201)
  })

  /** Signing out: the Player deletes the key it signed in with. Only a sign-in key can be deleted this way. */
  app.delete('/key', (c) => {
    const found = resolveKey(db, bearer(c.req.header('authorization')), 'lmp', deps.now())
    if (!found) throw new ApiError(401, 'unauthorized', 'This key is not valid on this server.')
    if (!isPlayerSignInKey(found.key)) {
      throw new ApiError(403, 'not_a_sign_in_key', 'This key was made in the console. Remove it there.')
    }
    db.delete(accessKeys).where(eq(accessKeys.id, found.key.id)).run()
    return c.body(null, 204)
  })

  return app
}
