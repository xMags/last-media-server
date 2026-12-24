import { eq } from 'drizzle-orm'
import { newPublicId } from '../auth/tokens.js'
import type { Db } from '../db/client.js'
import { linkedServices, settings } from '../db/schema.js'

/**
 * The add-ons a new server comes with, the same set Halo installs on its own:
 * Cinemeta for catalogues and title details, OpenSubtitles for subtitles, and
 * the TMDB add-on for more catalogues and cast photos. All serve metadata or
 * subtitles only, never media. In this order, which is the order they are asked in.
 */
export const DEFAULT_ADDONS = [
  { name: 'Cinemeta', url: 'https://v3-cinemeta.strem.io' },
  { name: 'OpenSubtitles v3', url: 'https://opensubtitles-v3.strem.io' },
  { name: 'The Movie Database', url: 'https://tmdb.elfhosted.com' },
] as const

/** Kept in the settings table but outside SETTINGS, so the console can neither see nor change it. */
const SEEDED_KEY = 'internal.defaultAddonsAdded'

/**
 * Adds the default add-ons once in a server's life. Once added, they are the
 * owner's like any other: removing one keeps it removed, because this never runs
 * again. Their manifests are fetched later (LinkedServices.fillManifests), since
 * the server may start without internet access. Returns how many were added.
 */
export function addDefaultAddons(db: Db, now: Date): number {
  return db.transaction((tx) => {
    if (tx.select().from(settings).where(eq(settings.key, SEEDED_KEY)).get()) return 0
    let added = 0
    DEFAULT_ADDONS.forEach((addon, i) => {
      const res = tx
        .insert(linkedServices)
        .values({
          publicId: newPublicId(),
          kind: 'addon',
          name: addon.name,
          url: addon.url,
          tokenEnc: null,
          manifest: null,
          enabled: true,
          onHomeNetwork: false,
          position: i,
          lastCheckAt: null,
          lastError: null,
          // A millisecond apart, so they keep this order.
          createdAt: new Date(now.getTime() + i),
        })
        .onConflictDoNothing()
        .run()
      added += res.changes
    })
    tx.insert(settings).values({ key: SEEDED_KEY, value: 'true' }).run()
    return added
  })
}
