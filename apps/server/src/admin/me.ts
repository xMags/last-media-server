import { and, count, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { getSetting } from '../config/settings.js'
import type { AppDeps, AppEnv } from '../context.js'
import { KEY_APPS, accessKeys, users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { KeyLabel, insertKey, toDto } from './keys.js'
import { requireSession } from './middleware.js'

/** Enough for every device a person owns; stops a member filling the database. */
export const MEMBER_KEY_LIMIT = 25

const CreateBody = z.object({ label: KeyLabel, app: z.enum(KEY_APPS) })

/**
 * The signed-in person's own page: their keys, which they create and revoke
 * themselves. Everything is scoped to the session's user, never to an id sent
 * by the client.
 */
export function meRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireSession(deps))

  app.get('/', (c) => {
    const user = c.get('user')
    const keys = db.select().from(accessKeys).where(eq(accessKeys.userId, user.id)).orderBy(accessKeys.createdAt).all()
    return c.json({
      name: user.name,
      role: user.role,
      serverName: getSetting(db, 'serverName'),
      outsideUrl: getSetting(db, 'outsideUrl'),
      keys: keys.map((k) => toDto(k, user)),
      keyLimit: MEMBER_KEY_LIMIT,
    })
  })

  app.post('/keys', async (c) => {
    const body = await readJson(c, CreateBody)
    const user = c.get('user')
    // Count and insert in one transaction, so parallel requests can't pass the limit together.
    const created = db.transaction(() => {
      // The account may have been removed while the request body was read: no key for it then.
      if (!db.select({ id: users.id }).from(users).where(eq(users.id, user.id)).get()) return 'gone' as const
      const n = db.select({ n: count() }).from(accessKeys).where(eq(accessKeys.userId, user.id)).get()?.n ?? 0
      if (user.role !== 'owner' && n >= MEMBER_KEY_LIMIT) return null
      return insertKey(deps, user, body.label, body.app)
    })
    if (created === 'gone') throw new ApiError(401, 'signed_out', 'Your account no longer exists.')
    if (!created) throw new ApiError(409, 'too_many_keys', `You have ${MEMBER_KEY_LIMIT} keys already. Revoke one you no longer use first.`)
    return c.json({ ...toDto(created.row, user), key: created.key }, 201)
  })

  app.delete('/keys/:id', (c) => {
    const user = c.get('user')
    const res = db
      .delete(accessKeys)
      .where(and(eq(accessKeys.publicId, c.req.param('id')), eq(accessKeys.userId, user.id)))
      .run()
    if (res.changes === 0) throw new ApiError(404, 'not_found', "That key doesn't exist.")
    return c.body(null, 204)
  })

  return app
}
