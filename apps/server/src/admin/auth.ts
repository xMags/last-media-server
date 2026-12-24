import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { deleteCookie, getCookie } from 'hono/cookie'
import { z } from 'zod'
import { PASSWORD_MAX, PASSWORD_MIN, hashPassword } from '../auth/password.js'
import { SESSION_COOKIE, createSession, deleteOtherSessions, deleteSession } from '../auth/sessions.js'
import { type AppDeps, type AppEnv, clientIp } from '../context.js'
import { users } from '../db/schema.js'
import { endHaloSignIn } from '../halo/accountKey.js'
import { endPlayerSignIns } from '../lmp/signInKey.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { requireSession, setSessionCookie } from './middleware.js'

const LoginBody = z.object({
  name: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(PASSWORD_MAX),
})

const PasswordBody = z.object({
  current: z.string().min(1).max(PASSWORD_MAX),
  next: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
})

const tooManyAttempts = (retryAfter: number) =>
  new ApiError(429, 'too_many_attempts', 'Too many attempts. Try again later.', { 'Retry-After': String(retryAfter) })

export function authRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()

  // Everyone signs in with the name and password of their one account: the owner, and members once they set a password.
  app.post('/login', async (c) => {
    const body = await readJson(c, LoginBody)
    const checked = await deps.passwordSignIn.check(body.name, body.password, clientIp(c, deps))
    if (!checked.ok) {
      if (checked.retryAfter > 0) throw tooManyAttempts(checked.retryAfter)
      throw new ApiError(401, 'wrong_credentials', "That name and password don't match.")
    }
    const { user } = checked
    if (!deps.passwordSignIn.stillCurrent(user)) throw new ApiError(401, 'wrong_credentials', "That name and password don't match.")
    const now = deps.now()
    deps.db.update(users).set({ lastActiveAt: now }).where(eq(users.id, user.id)).run()
    setSessionCookie(c, createSession(deps.db, user.id, c.req.header('user-agent'), now))
    return c.json({ name: user.name, role: user.role })
  })

  app.post('/logout', (c) => {
    const token = getCookie(c, SESSION_COOKIE)
    if (token) deleteSession(deps.db, token)
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.body(null, 204)
  })

  app.get('/me', requireSession(deps), (c) => {
    const user = c.get('user')
    return c.json({ name: user.name, role: user.role })
  })

  /** Signs out other browsers and every app signed in with the old password. */
  app.post('/password', requireSession(deps), async (c) => {
    const body = await readJson(c, PasswordBody)
    const user = c.get('user')
    const checked = await deps.passwordSignIn.confirm(user, body.current, c.get('sessionId'))
    if (!checked.ok) {
      if (checked.retryAfter > 0) throw tooManyAttempts(checked.retryAfter)
      throw new ApiError(403, 'wrong_password', "Your current password isn't right.")
    }
    const passwordHash = await hashPassword(body.next)
    // Only over the password just checked: if it changed meanwhile (another tab, an invite reset), that change stands.
    const changed = deps.db.update(users).set({ passwordHash }).where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash!))).run()
    if (changed.changes === 0) throw new ApiError(409, 'password_changed', 'Your password was just changed somewhere else. Sign in again and retry.')
    deleteOtherSessions(deps.db, user.id, c.get('sessionId'))
    deps.oidc.store.revokeAccount(user.publicId)
    endHaloSignIn(deps.db, user.id)
    endPlayerSignIns(deps.db, user.id)
    return c.body(null, 204)
  })

  return app
}
