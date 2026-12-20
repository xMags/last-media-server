import { count, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newPublicId } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { isUniqueViolation } from '../db/client.js'
import { accessKeys, users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { requireOwner } from './middleware.js'

const Name = z.string().trim().min(1).max(64)

const CreateBody = z.object({
  name: Name,
  allLibraries: z.boolean().default(true),
})

const UpdateBody = z
  .object({ name: Name.optional(), allLibraries: z.boolean().optional() })
  .refine((b) => b.name !== undefined || b.allLibraries !== undefined, { message: 'Nothing to change.' })

type UserRow = typeof users.$inferSelect

function toDto(u: UserRow, keyCount: number) {
  return {
    id: u.publicId,
    name: u.name,
    role: u.role,
    allLibraries: u.allLibraries,
    keyCount,
    createdAt: u.createdAt.toISOString(),
    lastActiveAt: u.lastActiveAt?.toISOString() ?? null,
  }
}

const nameTaken = () => new ApiError(409, 'name_taken', 'Someone already has that name.')

export function userRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  const findUser = (publicId: string): UserRow => {
    const u = db.select().from(users).where(eq(users.publicId, publicId)).get()
    if (!u) throw new ApiError(404, 'not_found', "That user doesn't exist.")
    return u
  }

  const keyCountOf = (userId: number) =>
    db.select({ n: count() }).from(accessKeys).where(eq(accessKeys.userId, userId)).get()?.n ?? 0

  app.get('/', (c) => {
    const rows = db
      .select({ user: users, keyCount: count(accessKeys.id) })
      .from(users)
      .leftJoin(accessKeys, eq(accessKeys.userId, users.id))
      .groupBy(users.id)
      .orderBy(users.createdAt)
      .all()
    return c.json(rows.map((r) => toDto(r.user, r.keyCount)))
  })

  app.post('/', async (c) => {
    const body = await readJson(c, CreateBody)
    try {
      const u = db
        .insert(users)
        .values({ publicId: newPublicId(), name: body.name, role: 'member', allLibraries: body.allLibraries, createdAt: deps.now() })
        .returning()
        .get()
      return c.json(toDto(u, 0), 201)
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken()
      throw err
    }
  })

  app.patch('/:id', async (c) => {
    const body = await readJson(c, UpdateBody)
    const u = findUser(c.req.param('id'))
    if (u.role === 'owner' && body.allLibraries === false) {
      throw new ApiError(400, 'owner_sees_all', 'The owner always sees every library.')
    }
    try {
      const updated = db
        .update(users)
        .set({ ...(body.name !== undefined && { name: body.name }), ...(body.allLibraries !== undefined && { allLibraries: body.allLibraries }) })
        .where(eq(users.id, u.id))
        .returning()
        .get()
      if (!updated) throw new ApiError(404, 'not_found', "That user doesn't exist.")
      return c.json(toDto(updated, keyCountOf(u.id)))
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken()
      throw err
    }
  })

  app.delete('/:id', (c) => {
    const u = findUser(c.req.param('id'))
    if (u.role === 'owner') throw new ApiError(400, 'cannot_remove_owner', "The owner can't be removed.")
    // Keys and sessions go with the user (ON DELETE CASCADE).
    db.delete(users).where(eq(users.id, u.id)).run()
    return c.body(null, 204)
  })

  return app
}
