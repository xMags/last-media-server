import { and, eq, ne } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { sessions, users } from '../db/schema.js'
import { newSessionToken, sha256Hex } from './tokens.js'

export const SESSION_COOKIE = 'lms_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Sliding expiry is written at most this often, to avoid a write per request. */
const TOUCH_INTERVAL_MS = 60 * 1000

export type UserRow = typeof users.$inferSelect

export function createSession(db: Db, userId: number, userAgent: string | undefined, now: Date): string {
  const token = newSessionToken()
  db.insert(sessions)
    .values({
      id: sha256Hex(token),
      userId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      userAgent: userAgent?.slice(0, 256) ?? null,
    })
    .run()
  return token
}

/** The signed-in user for `token`, or null. Expired sessions are deleted on sight. */
export function resolveSession(db: Db, token: string, now: Date): { user: UserRow; sessionId: string } | null {
  const id = sha256Hex(token)
  const row = db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, id))
    .get()
  if (!row) return null
  if (row.session.expiresAt.getTime() <= now.getTime()) {
    db.delete(sessions).where(eq(sessions.id, id)).run()
    return null
  }
  if (now.getTime() - row.session.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
    db.update(sessions)
      .set({ lastSeenAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) })
      .where(eq(sessions.id, id))
      .run()
    db.update(users).set({ lastActiveAt: now }).where(eq(users.id, row.user.id)).run()
  }
  return { user: row.user, sessionId: id }
}

export function deleteSession(db: Db, token: string): void {
  db.delete(sessions).where(eq(sessions.id, sha256Hex(token))).run()
}

/** Signs the user out everywhere except `keepSessionId`, e.g. after a password change. */
export function deleteOtherSessions(db: Db, userId: number, keepSessionId: string): void {
  db.delete(sessions)
    .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
    .run()
}
