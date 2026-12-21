import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { PASSWORD_MAX, PASSWORD_MIN, hashPassword } from '../auth/password.js'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import { createSession } from '../auth/sessions.js'
import { newPublicId } from '../auth/tokens.js'
import { type AppDeps, type AppEnv, clientIp } from '../context.js'
import { isUniqueViolation } from '../db/client.js'
import { users } from '../db/schema.js'
import { limitKey } from '../auth/passwordSignIn.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { setSessionCookie } from './middleware.js'

const ClaimBody = z.object({
  code: z.string().min(1).max(32),
  name: z.string().trim().min(1).max(64),
  password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
})

export function ownerExists(deps: AppDeps): boolean {
  return deps.db.select({ id: users.id }).from(users).where(eq(users.role, 'owner')).get() !== undefined
}

export function setupRoutes(deps: AppDeps) {
  const attempts = new FixedWindowLimiter(10, 15 * 60 * 1000)
  const app = new Hono<AppEnv>()

  app.get('/', (c) => c.json({ claimed: ownerExists(deps) }))

  app.post('/claim', async (c) => {
    const ip = limitKey(clientIp(c, deps))
    const body = await readJson(c, ClaimBody)
    // Checked and counted with no await in between, so simultaneous guesses can't all pass.
    const wait = attempts.retryAfter(ip)
    if (wait > 0) {
      throw new ApiError(429, 'too_many_attempts', 'Too many attempts. Try again later.', { 'Retry-After': String(wait) })
    }
    if (ownerExists(deps)) throw new ApiError(409, 'already_claimed', 'This server already has an owner.')
    if (!deps.setupCode.matches(body.code)) {
      attempts.hit(ip)
      throw new ApiError(403, 'wrong_code', "That setup code isn't right. Check the server's log.")
    }

    const passwordHash = await hashPassword(body.password)
    const now = deps.now()
    let userId: number
    try {
      // The partial unique index on role='owner' makes a second concurrent claim fail here.
      userId = deps.db.transaction((tx) => {
        const row = tx
          .insert(users)
          .values({ publicId: newPublicId(), name: body.name, role: 'owner', passwordHash, allLibraries: true, createdAt: now, lastActiveAt: now })
          .returning({ id: users.id })
          .get()
        return row.id
      })
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'already_claimed', 'This server already has an owner.')
      throw err
    }
    deps.setupCode.consume()
    attempts.reset(ip)
    deps.log.info('Server claimed', { owner: body.name })
    setSessionCookie(c, createSession(deps.db, userId, c.req.header('user-agent'), now))
    return c.json({ name: body.name, role: 'owner' }, 201)
  })

  return app
}
