import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { accessKeys, libraries, userLibraries, users } from '../db/schema.js'

type UserRow = typeof users.$inferSelect

/** Library row ids the user may see. */
export function visibleLibraryIds(db: Db, user: UserRow): number[] {
  if (user.role === 'owner' || user.allLibraries) {
    return db.select({ id: libraries.id }).from(libraries).all().map((r) => r.id)
  }
  return db.select({ id: userLibraries.libraryId }).from(userLibraries).where(eq(userLibraries.userId, user.id)).all().map((r) => r.id)
}

export function canSeeLibrary(db: Db, user: UserRow, libraryId: number): boolean {
  if (user.role === 'owner' || user.allLibraries) return true
  return (
    db
      .select({ x: userLibraries.libraryId })
      .from(userLibraries)
      .where(and(eq(userLibraries.userId, user.id), eq(userLibraries.libraryId, libraryId)))
      .get() !== undefined
  )
}

/** The key (and its user) named by a signed link, if the key still exists. */
export function keyByPublicId(db: Db, publicId: string) {
  return (
    db
      .select({ key: accessKeys, user: users })
      .from(accessKeys)
      .innerJoin(users, eq(users.id, accessKeys.userId))
      .where(eq(accessKeys.publicId, publicId))
      .get() ?? null
  )
}
