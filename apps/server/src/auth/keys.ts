import { eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type KeyApp, accessKeys, users } from '../db/schema.js'
import { randomString, sha256Hex } from './tokens.js'

export const KEY_PREFIX = 'lms_'
const KEY_BODY_LENGTH = 32 // base62, about 190 bits
const KEY_PATTERN = /^lms_[0-9A-Za-z]{32}$/
const TOUCH_INTERVAL_MS = 60 * 1000

export type AccessKeyRow = typeof accessKeys.$inferSelect
export type UserRow = typeof users.$inferSelect

export interface NewKey {
  key: string
  hash: string
  last4: string
}

export function generateKey(): NewKey {
  const key = KEY_PREFIX + randomString(KEY_BODY_LENGTH)
  return { key, hash: sha256Hex(key), last4: key.slice(-4) }
}

/**
 * Looks a presented key up by its hash. A key opens only the app it was made for, or all of
 * them when it was made for any: a Halo key travels in web addresses, so one that leaks must
 * not open the person's music account too. Malformed input is rejected before any database
 * work. Usage times are written at most once a minute per key.
 */
export function resolveKey(db: Db, presented: string, app: Exclude<KeyApp, 'any'>, now: Date): { key: AccessKeyRow; user: UserRow } | null {
  if (!KEY_PATTERN.test(presented)) return null
  const row = db
    .select({ key: accessKeys, user: users })
    .from(accessKeys)
    .innerJoin(users, eq(users.id, accessKeys.userId))
    .where(eq(accessKeys.keyHash, sha256Hex(presented)))
    .get()
  if (!row || (row.key.app !== app && row.key.app !== 'any')) return null
  const last = row.key.lastUsedAt?.getTime() ?? 0
  if (now.getTime() - last >= TOUCH_INTERVAL_MS) {
    db.update(accessKeys).set({ lastUsedAt: now }).where(eq(accessKeys.id, row.key.id)).run()
    db.update(users).set({ lastActiveAt: now }).where(eq(users.id, row.user.id)).run()
  }
  return row
}
