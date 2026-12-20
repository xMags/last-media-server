import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * Integer `id` columns never leave the server. Anything a client sees or sends
 * back is a `publicId`: random, unguessable and stable.
 */

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    name: text('name').notNull(),
    role: text('role', { enum: ['owner', 'member'] }).notNull(),
    /** Argon2id PHC string. Only the owner signs in to the console, so members have none. */
    passwordHash: text('password_hash'),
    allLibraries: integer('all_libraries', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastActiveAt: integer('last_active_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    uniqueIndex('users_name_unique').on(sql`lower(${t.name})`),
    // At most one owner, enforced by the database rather than by request order.
    uniqueIndex('users_one_owner').on(t.role).where(sql`${t.role} = 'owner'`),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    /** SHA-256 of the session token; the token itself is only in the browser cookie. */
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user').on(t.userId)],
)

export const KEY_APPS = ['halo', 'lmp', 'subsonic', 'any'] as const
export type KeyApp = (typeof KEY_APPS)[number]

export const accessKeys = sqliteTable(
  'access_keys',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    app: text('app', { enum: KEY_APPS }).notNull(),
    /** SHA-256 of the key. Keys carry ~190 bits of randomness, so a fast hash is enough. */
    keyHash: text('key_hash').notNull().unique(),
    /** Last four characters, so the owner can tell keys apart. */
    last4: text('last4').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('access_keys_user').on(t.userId)],
)

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  /** JSON-encoded value. */
  value: text('value').notNull(),
})
