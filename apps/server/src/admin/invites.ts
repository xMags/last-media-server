import { and, eq, gt } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { PASSWORD_MAX, PASSWORD_MIN, hashPassword } from '../auth/password.js'
import { createSession } from '../auth/sessions.js'
import { sha256Hex } from '../auth/tokens.js'
import { getSetting } from '../config/settings.js'
import type { AppDeps, AppEnv } from '../context.js'
import type { Db } from '../db/client.js'
import { invites, sessions, users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { endHaloSignIn } from '../halo/accountKey.js'
import { endPlayerSignIns } from '../lmp/signInKey.js'
import { readJson } from '../http/validate.js'
import { setSessionCookie } from './middleware.js'

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Invite tokens are 32 random bytes in base64url. */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/

const PasswordBody = z.object({ password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX) })

function liveInvite(db: Db, token: string, now: Date) {
  if (!INVITE_TOKEN.test(token)) return undefined
  return db
    .select({ invite: invites, user: users })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(and(eq(invites.tokenHash, sha256Hex(token)), gt(invites.expiresAt, now)))
    .get()
}

const invalid = () => new ApiError(404, 'invite_invalid', 'This invite has expired or was already used. Ask the owner for a new one.')

/**
 * Public: a member opens their one-time invite link and sets the password of
 * their account. After that the same name and password sign in to the console
 * and to apps. A new invite for someone who already has a password is how the
 * owner resets it.
 */
export function inviteRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()

  app.get('/:token', (c) => {
    const found = liveInvite(db, c.req.param('token'), deps.now())
    if (!found || found.user.role !== 'member') throw invalid()
    return c.json({ serverName: getSetting(db, 'serverName'), name: found.user.name, hasPassword: found.user.passwordHash !== null })
  })

  app.post('/:token', async (c) => {
    const token = c.req.param('token')
    const body = await readJson(c, PasswordBody)
    if (!liveInvite(db, token, deps.now())) throw invalid()
    const passwordHash = await hashPassword(body.password)
    const now = deps.now()
    // Checked again inside the transaction: of two tabs using one invite, only the first sets a password.
    const user = db.transaction((tx) => {
      const found = tx
        .select({ invite: invites, user: users })
        .from(invites)
        .innerJoin(users, eq(users.id, invites.userId))
        .where(and(eq(invites.tokenHash, sha256Hex(token)), gt(invites.expiresAt, now)))
        .get()
      if (!found || found.user.role !== 'member') return null
      tx.update(users).set({ passwordHash, lastActiveAt: now }).where(eq(users.id, found.user.id)).run()
      tx.delete(invites).where(eq(invites.id, found.invite.id)).run()
      // A reset ends everything signed in with the old password.
      tx.delete(sessions).where(eq(sessions.userId, found.user.id)).run()
      return found.user
    })
    if (!user) throw invalid()
    deps.oidc.store.revokeAccount(user.publicId)
    endHaloSignIn(db, user.id)
    endPlayerSignIns(db, user.id)
    setSessionCookie(c, createSession(db, user.id, c.req.header('user-agent'), now))
    return c.json({ name: user.name, role: user.role })
  })

  return app
}
