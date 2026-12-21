import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import { settings } from '../db/schema.js'

/**
 * Owner-changeable settings, stored as JSON in the settings table. Each has a
 * schema and a default, so a bad or missing row never breaks the server.
 */
export const SETTINGS = {
  serverName: { schema: z.string().trim().min(1).max(64), default: 'Last Media Server' },
  /** Public address that reaches this server from outside the home, e.g. https://media.example.com. */
  outsideUrl: { schema: z.union([z.literal(''), z.string().url().max(512).regex(/^https?:\/\//)]), default: '' },
  watchFolders: { schema: z.boolean(), default: true },
  /** Hours between full rescans; 0 turns them off. */
  rescanHours: { schema: z.number().int().min(0).max(168), default: 6 },
  metadataLanguage: { schema: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/), default: 'en' },
  /** The owner's own TMDB key; optional. */
  tmdbKey: { schema: z.string().trim().max(256), default: '' },
  /** Whether a reverse proxy or tunnel on the home network forwards requests here; see http/clientAddress.ts. */
  behindProxy: { schema: z.boolean(), default: false },
  /** How the server is reached from outside: not at all, through the built-in Cloudflare Tunnel, or through the owner's own reverse proxy. */
  outsideMode: { schema: z.enum(['off', 'tunnel', 'proxy']), default: 'off' },
} as const

export type SettingKey = keyof typeof SETTINGS
export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTINGS)[K]['schema']>
export type AllSettings = { [K in SettingKey]: SettingValue<K> }

export function getSetting<K extends SettingKey>(db: Db, key: K): SettingValue<K> {
  const row = db.select().from(settings).where(eq(settings.key, key)).get()
  const def = SETTINGS[key]
  if (!row) return def.default as SettingValue<K>
  try {
    const parsed = def.schema.safeParse(JSON.parse(row.value))
    return (parsed.success ? parsed.data : def.default) as SettingValue<K>
  } catch {
    return def.default as SettingValue<K>
  }
}

/**
 * Whether forwarded headers (client address, original host and scheme) come
 * from a proxy of the owner's: the built-in tunnel and the owner's own proxy
 * both forward requests, and the older switch still counts.
 */
export function trustsProxy(db: Db): boolean {
  return getSetting(db, 'outsideMode') !== 'off' || getSetting(db, 'behindProxy')
}

export function getAllSettings(db: Db): AllSettings {
  const out = {} as Record<string, unknown>
  for (const key of Object.keys(SETTINGS) as SettingKey[]) out[key] = getSetting(db, key)
  return out as AllSettings
}

/** Validates and writes several settings in one transaction. Throws the zod error for bad input. */
export function setSettings(db: Db, values: Partial<Record<SettingKey, unknown>>): void {
  const rows: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(values)) {
    const def = Object.hasOwn(SETTINGS, key) ? SETTINGS[key as SettingKey] : undefined
    if (!def) continue
    rows.push({ key, value: JSON.stringify(def.schema.parse(value)) })
  }
  db.transaction((tx) => {
    for (const r of rows) {
      tx.insert(settings).values(r).onConflictDoUpdate({ target: settings.key, set: { value: r.value } }).run()
    }
  })
}
