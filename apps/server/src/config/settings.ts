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
  /*
   * Single sign-on for members (auth/sso.ts). Written only through /api/sso/config,
   * which tests the provider first and seals the client secret.
   */
  ssoEnabled: { schema: z.boolean(), default: false },
  /** OpenID Connect issuer, e.g. https://auth.example.com/application/o/media/. */
  ssoIssuer: { schema: z.union([z.literal(''), z.string().url().max(512).regex(/^https?:\/\//)]), default: '' },
  ssoClientId: { schema: z.string().trim().max(512), default: '' },
  /** Sealed with the server secret (auth/crypto.ts); never sent to the console. */
  ssoClientSecret: { schema: z.string().max(4096), default: '' },
  /** Shown on the sign-in button: "Sign in with <label>". */
  ssoLabel: { schema: z.string().trim().min(1).max(40), default: 'single sign-on' },
  /**
   * The provider's client id for the Halo app (a public client), used to sign in to
   * Halo with this server (halo/routes.ts). Access tokens must name it as audience.
   */
  haloClientId: { schema: z.string().trim().max(512), default: '' },
} as const

/** Settings the generic settings route may not touch. */
export const SSO_SETTING_KEYS = ['ssoEnabled', 'ssoIssuer', 'ssoClientId', 'ssoClientSecret', 'ssoLabel', 'haloClientId'] as const satisfies readonly SettingKey[]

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

export function getAllSettings(db: Db): AllSettings {
  const out = {} as Record<string, unknown>
  for (const key of Object.keys(SETTINGS) as SettingKey[]) out[key] = getSetting(db, key)
  return out as AllSettings
}

/** Validates and writes several settings in one transaction. Throws the zod error for bad input. */
export function setSettings(db: Db, values: Partial<Record<SettingKey, unknown>>): void {
  const rows: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(values)) {
    const def = SETTINGS[key as SettingKey]
    if (!def) continue
    rows.push({ key, value: JSON.stringify(def.schema.parse(value)) })
  }
  db.transaction((tx) => {
    for (const r of rows) {
      tx.insert(settings).values(r).onConflictDoUpdate({ target: settings.key, set: { value: r.value } }).run()
    }
  })
}
