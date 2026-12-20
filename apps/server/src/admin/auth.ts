import { eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { deleteCookie, getCookie } from 'hono/cookie'
import { z } from 'zod'
import { PASSWORD_MAX, PASSWORD_MIN, dummyPasswordHash, hashPassword, verifyPassword } from '../auth/password.js'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import { SESSION_COOKIE, createSession, deleteOtherSessions, deleteSession } from '../auth/sessions.js'
import { type AppDeps, type AppEnv, clientIp } from '../context.js'
import { users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { requireOwner, requireSession, setSessionCookie } from './middleware.js'

const LoginBody = z.object({
  name: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(PASSWORD_MAX),
})

const PasswordBody = z.object({
  current: z.string().min(1).max(PASSWORD_MAX),
  next: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
})

const WINDOW_MS = 15 * 60 * 1000

export function authRoutes(deps: AppDeps) {
  // Failures per address, plus a ceiling across all addresses for spread-out guessing.
  const perIp = new FixedWindowLimiter(10, WINDOW_MS)
  const overall = new FixedWindowLimiter(100, WINDOW_MS)
  const app = new Hono<AppEnv>()

  app.post('/login', async (c) => {
    const ip = clientIp(c, deps)
    const wait = Math.max(perIp.retryAfter(ip), overall.retryAfter('all'))
    if (wait > 0) {
      throw new ApiError(429, 'too_many_attempts', 'Too many attempts. Try again later.', { 'Retry-After': String(wait) })
    }
    const body = await readJson(c, LoginBody)
    const user = deps.db
      .select()
      .from(users)
      .where(sql`lower(${users.name}) = lower(${body.name})`)
      .get()
    let ok = false
    if (user?.role === 'owner' && user.passwordHash) {
      ok = await verifyPassword(user.passwordHash, body.password)
    } else {
      // Same work as a real check, so timing doesn't reveal whether the name exists.
      await verifyPassword(await dummyPasswordHash(), body.password)
    }
    if (!ok || !user) {
      perIp.hit(ip)
      overall.hit('all')
      throw new ApiError(401, 'wrong_credentials', "That name and password don't match.")
    }
    perIp.reset(ip)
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

  app.post('/password', requireOwner(deps), async (c) => {
    const body = await readJson(c, PasswordBody)
    const user = c.get('user')
    if (!user.passwordHash || !(await verifyPassword(user.passwordHash, body.current))) {
      throw new ApiError(403, 'wrong_password', "Your current password isn't right.")
    }
    const passwordHash = await hashPassword(body.next)
    deps.db.update(users).set({ passwordHash }).where(eq(users.id, user.id)).run()
    deleteOtherSessions(deps.db, user.id, c.get('sessionId'))
    return c.body(null, 204)
  })

  return app
}
