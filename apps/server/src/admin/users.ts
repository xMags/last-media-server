import { and, count, eq, gt, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newPublicId, newSessionToken, sha256Hex } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { type Db, isUniqueViolation } from '../db/client.js'
import { accessKeys, invites, libraries, sessions, userIdentities, userLibraries, users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { requireOwner } from './middleware.js'
import { INVITE_TTL_MS } from './sso.js'

const Name = z.string().trim().min(1).max(64)
/** Library public ids; used when `allLibraries` is false. */
const LibraryIds = z.array(z.string().min(1).max(64)).max(200)

const CreateBody = z.object({
  name: Name,
  allLibraries: z.boolean().default(true),
  libraryIds: LibraryIds.default([]),
})

const UpdateBody = z
  .object({ name: Name.optional(), allLibraries: z.boolean().optional(), libraryIds: LibraryIds.optional() })
  .refine((b) => b.name !== undefined || b.allLibraries !== undefined || b.libraryIds !== undefined, { message: 'Nothing to change.' })

type UserRow = typeof users.$inferSelect

const nameTaken = () => new ApiError(409, 'name_taken', 'Someone already has that name.')

/** Turns library public ids into row ids, refusing unknown ones. */
function resolveLibraryIds(db: Db, publicIds: string[]): number[] {
  if (!publicIds.length) return []
  const unique = [...new Set(publicIds)]
  const rows = db.select({ id: libraries.id }).from(libraries).where(inArray(libraries.publicId, unique)).all()
  if (rows.length !== unique.length) throw new ApiError(400, 'unknown_library', 'One of those libraries no longer exists.')
  return rows.map((r) => r.id)
}

export function userRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  const findUser = (publicId: string): UserRow => {
    const u = db.select().from(users).where(eq(users.publicId, publicId)).get()
    if (!u) throw new ApiError(404, 'not_found', "That user doesn't exist.")
    return u
  }

  const toDto = (u: UserRow) => {
    const keyCount = db.select({ n: count() }).from(accessKeys).where(eq(accessKeys.userId, u.id)).get()?.n ?? 0
    const libs = u.allLibraries
      ? []
      : db
          .select({ id: libraries.publicId })
          .from(userLibraries)
          .innerJoin(libraries, eq(libraries.id, userLibraries.libraryId))
          .where(eq(userLibraries.userId, u.id))
          .all()
          .map((r) => r.id)
    const identity = db.select({ email: userIdentities.email }).from(userIdentities).where(eq(userIdentities.userId, u.id)).get()
    const invite = db
      .select({ expiresAt: invites.expiresAt })
      .from(invites)
      .where(and(eq(invites.userId, u.id), gt(invites.expiresAt, deps.now())))
      .get()
    return {
      id: u.publicId,
      name: u.name,
      role: u.role,
      allLibraries: u.allLibraries,
      libraryIds: libs,
      keyCount,
      /** Single sign-on: linked account (email for display only) and any invite still open. */
      sso: { linked: identity !== undefined, email: identity?.email ?? null },
      inviteExpiresAt: invite?.expiresAt.toISOString() ?? null,
      createdAt: u.createdAt.toISOString(),
      lastActiveAt: u.lastActiveAt?.toISOString() ?? null,
    }
  }

  app.get('/', (c) => c.json(db.select().from(users).orderBy(users.createdAt).all().map(toDto)))

  app.post('/', async (c) => {
    const body = await readJson(c, CreateBody)
    const libIds = resolveLibraryIds(db, body.libraryIds)
    try {
      const u = db.transaction((tx) => {
        const row = tx
          .insert(users)
          .values({ publicId: newPublicId(), name: body.name, role: 'member', allLibraries: body.allLibraries, createdAt: deps.now() })
          .returning()
          .get()
        if (libIds.length) tx.insert(userLibraries).values(libIds.map((libraryId) => ({ userId: row.id, libraryId }))).run()
        return row
      })
      return c.json(toDto(u), 201)
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken()
      throw err
    }
  })

  app.patch('/:id', async (c) => {
    const body = await readJson(c, UpdateBody)
    const u = findUser(c.req.param('id'))
    if (u.role === 'owner' && (body.allLibraries === false || body.libraryIds !== undefined)) {
      throw new ApiError(400, 'owner_sees_all', 'The owner always sees every library.')
    }
    const libIds = body.libraryIds ? resolveLibraryIds(db, body.libraryIds) : null
    try {
      const updated = db.transaction((tx) => {
        const row = tx
          .update(users)
          .set({
            ...(body.name !== undefined && { name: body.name }),
            ...(body.allLibraries !== undefined && { allLibraries: body.allLibraries }),
          })
          .where(eq(users.id, u.id))
          .returning()
          .get()
        if (libIds) {
          tx.delete(userLibraries).where(eq(userLibraries.userId, u.id)).run()
          if (libIds.length) tx.insert(userLibraries).values(libIds.map((libraryId) => ({ userId: u.id, libraryId }))).run()
        }
        return row
      })
      if (!updated) throw new ApiError(404, 'not_found', "That user doesn't exist.")
      return c.json(toDto(updated))
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken()
      throw err
    }
  })

  /**
   * A fresh one-time invite link for a member, replacing any earlier one. The
   * token is in this response only; the server keeps its hash.
   */
  app.post('/:id/invite', (c) => {
    const u = findUser(c.req.param('id'))
    if (u.role === 'owner') throw new ApiError(400, 'owner_no_invite', 'The owner signs in with a password.')
    const token = newSessionToken()
    const now = deps.now()
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS)
    db.transaction(() => {
      db.delete(invites).where(eq(invites.userId, u.id)).run()
      db.insert(invites).values({ userId: u.id, tokenHash: sha256Hex(token), createdAt: now, expiresAt }).run()
    })
    return c.json({ token, expiresAt: expiresAt.toISOString() }, 201)
  })

  app.delete('/:id/invite', (c) => {
    const u = findUser(c.req.param('id'))
    db.delete(invites).where(eq(invites.userId, u.id)).run()
    return c.body(null, 204)
  })

  /** Unlinks the member's sign-on account and signs them out of the console. Their keys keep working. */
  app.delete('/:id/identity', (c) => {
    const u = findUser(c.req.param('id'))
    db.transaction(() => {
      db.delete(userIdentities).where(eq(userIdentities.userId, u.id)).run()
      if (u.role === 'member') db.delete(sessions).where(eq(sessions.userId, u.id)).run()
    })
    return c.body(null, 204)
  })

  app.delete('/:id', (c) => {
    const u = findUser(c.req.param('id'))
    if (u.role === 'owner') throw new ApiError(400, 'cannot_remove_owner', "The owner can't be removed.")
    // Keys, sessions, library grants, invites and the sign-on link go with the user (ON DELETE CASCADE).
    db.delete(users).where(eq(users.id, u.id)).run()
    return c.body(null, 204)
  })

  return app
}
