import { randomUUID } from 'node:crypto'
import { and, asc, count, eq, isNull, lt, notInArray, sql } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import { type AppDeps, forwardedTrusted } from '../context.js'
import { haloAddons, haloLibrary, haloSettings, haloWatchStates } from '../db/schema.js'
import type { LinkRow, Viewer } from '../links/service.js'
import { addonRoutes, type OwnFilesOnly } from '../surfaces/addon.js'
import { publicOrigin } from '../surfaces/common.js'
import { closestCopy } from '../surfaces/nextEpisode.js'
import { haloAccessKey } from './accountKey.js'
import { HALO_CLIENT_ID, HALO_SCOPES, SignInService, requestOrigin } from '../oidc/service.js'
import { HaloAuth, type HaloAuthVariables, type HaloUser } from './auth.js'
import { limitAnswers } from './limitAnswers.js'
import { parseManifest } from './core/addon/manifest.js'
import {
  catalogExtraProblem,
  fetchCatalog,
  fetchManifests,
  MAX_BINGE_GROUP_LENGTH,
  RESOLVE_TIMEOUT_MS,
  resolveMetaWithCast,
  resolveNextEpisode,
  resolveStreams,
  resolveSubtitles,
  subtitleQueryProblem,
  type ResolvableAddon,
  type ResolveContext,
} from './core/addon/resolve.js'
import type { Manifest } from './core/addon/types.js'
import type { AddonEntry, LibraryItem, WatchState } from './core/api/types.js'
import { safeFetch as guardedFetch } from './core/safeFetch.js'
import { ProxyTargetError } from './core/proxyGuard.js'
import { MAX_LINE_MBPS, MAX_RUNTIME_SECONDS, MAX_SCREEN_HEIGHT, rankStreamResults } from './core/sources/ranking.js'
import { peopleRoutes } from './people.js'
import { withFreshPosters } from './savedPosters.js'

/**
 * Halo's account API, so a member can sign in to Halo with this server and
 * keep their add-ons, library, watch history and settings here. The routes,
 * their checks and their sync rules follow Halo's own server
 * (apps/api/src/app.ts in the Halo repository) route for route; lookups and
 * ranking run Halo's own code (./core). Only what differs is written here:
 *
 * - Sign-in is this server's own sign-in service (oidc/), with each
 *   person's name and password here (./auth.ts).
 * - The add-ons for everyone are this server's own files, then the add-ons
 *   the owner linked, in the console's order. The owner manages them in the
 *   console, so nobody is an administrator through Halo.
 * - Addresses of the add-ons for everyone never reach the app: the files
 *   add-on's carries the member's key, linked ones can carry the owner's.
 * - People search and link lookups (./people.ts) run on the TMDB key the owner
 *   saved in the console, and are off without one.
 */

// Client sends only transport URLs (array order = priority). Manifests are
// always fetched here, so a client can never install a forged manifest.
const addonUrlsSchema = z
  .array(z.string().url())
  .max(50)
  .superRefine((urls, ctx) => {
    const seen = new Set<string>()
    for (const url of urls) {
      if (seen.has(url)) ctx.addIssue({ code: 'custom', message: `duplicate transportUrl: ${url}` })
      seen.add(url)
    }
  })

/** The largest answer read from an add-on, unpacked. Real ones are far smaller. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** Files one member may fetch through /addon-proxy a minute. Halo's apps use it for a title's subtitles. */
const PROXIED_FILES_PER_MINUTE = 120
/** Manifests have a lower limit, because a member can have a whole list of them read at once. */
const MAX_MANIFEST_BYTES = 1024 * 1024

/** Ceilings on what one member can store: far above real use, below what would fill the disk. */
const MAX_SYNC_ROWS = 20_000
/** Live items one member may keep; past it a sync is refused and rolled back. */
const MAX_STORED_ROWS = 100_000
/**
 * Removal markers are kept this long so every device hears of a removal, then dropped,
 * so the stored rows of a member who keeps adding and removing don't grow forever.
 */
const TOMBSTONE_KEEP_MS = 180 * 24 * 60 * 60 * 1000

class TooMuchSaved extends Error {}

function assertStoredWithin(n: number): void {
  if (n > MAX_STORED_ROWS) throw new TooMuchSaved()
}

const tooMuch = (c: Context) => c.json({ error: 'This account has too many saved items. Remove some and try again.' }, 413)

const librarySchema = z.array(
  z.object({
    id: z.string().min(1).max(512),
    type: z.string().min(1).max(64),
    name: z.string().min(1).max(512),
    poster: z.string().url().max(2048).optional(),
    addedAt: z.number().int().positive(),
    removedAt: z.number().int().positive().optional(),
    updatedAt: z.number().int().positive(),
  }),
).max(MAX_SYNC_ROWS)

// Known fields checked, unknown ones kept, so a newer app's settings survive.
const settingsSchema = z.object({
  value: z.looseObject({
    preferredAudioLang: z.string().max(8).optional(),
    preferredSubtitleLang: z.string().max(8).optional(),
    videoFitMode: z.enum(['cover', 'contain']).optional(),
    subtitleScalePercent: z.number().int().min(50).max(200).optional(),
    subtitleFontFamily: z.string().min(1).max(64).optional(),
    subtitleOutline: z.enum(['none', 'thin', 'normal', 'thick']).optional(),
    subtitleShadow: z.boolean().optional(),
    playbackRate: z.number().min(0.25).max(4).optional(),
    autoplayNextEpisode: z.boolean().optional(),
    catalogLanguage: z.string().min(1).max(64).optional(),
  }),
  updatedAt: z.number().int().positive(),
})

const watchStatesSchema = z.array(
  z.object({
    videoId: z.string().min(1).max(512),
    itemId: z.string().min(1).max(512),
    positionSec: z.number().min(0),
    durationSec: z.number().min(0),
    watched: z.boolean(),
    name: z.string().min(1).max(512).optional(),
    poster: z.string().url().max(2048).optional(),
    removedAt: z.number().int().positive().optional(),
    updatedAt: z.number().int().positive(),
  }),
).max(MAX_SYNC_ROWS)

const addonPatchSchema = z.object({ hideCatalogs: z.boolean() })

/** One optional ranking number: plain decimal digits within `max`; missing reads as unknown (0). */
const rankingNumber = (max: number) =>
  z
    .string()
    .max(24)
    .regex(/^\d+(\.\d+)?$/)
    .transform(Number)
    .pipe(z.number().finite().min(0).max(max))
    .optional()
    .transform((value) => value ?? 0)

const streamRankingQuerySchema = z.object({
  lineMbps: rankingNumber(MAX_LINE_MBPS),
  // Retired in Halo; still checked because older apps send it.
  screenHeight: rankingNumber(MAX_SCREEN_HEIGHT),
  runtimeSeconds: rankingNumber(MAX_RUNTIME_SECONDS),
})

/** Tries of one add-on list save that keeps losing a race with another before it gives up. */
const ADDON_SAVE_ATTEMPTS = 3
/** Thrown inside an add-on list transaction to roll it back: a URL it kept was removed meanwhile. */
class AddonListChanged extends Error {}

/** The id the app knows this server's own files add-on by. */
const FILES_ADDON_ID = 'lms-files'
const OWN_ADDONS_PROBLEM = 'ownAddons must be device'

type Effective = AddonEntry & { transportUrl: string }
type HaloContext = Context<{ Variables: HaloAuthVariables }>

export interface HaloRouteOptions {
  /** Fetch for members' own add-ons, for tests. Defaults to Halo's guarded fetch, which refuses home-network addresses. */
  memberFetch?: typeof fetch
  /** Fetch for the owner's linked add-ons, for tests. */
  linkFetch?: typeof fetch
}

export function haloRoutes(deps: AppDeps, options: HaloRouteOptions = {}) {
  const { db } = deps
  const auth = new HaloAuth({ db, oidc: deps.oidc, now: deps.now })
  const unlimitedFetch = options.memberFetch ?? guardedFetch
  const memberFetch = limitAnswers(unlimitedFetch, MAX_ANSWER_BYTES)
  const manifestFetch = limitAnswers(unlimitedFetch, MAX_MANIFEST_BYTES)
  const proxiedFiles = new FixedWindowLimiter(PROXIED_FILES_PER_MINUTE, 60_000)
  // The files add-on, asked in process rather than over the network.
  const files = new Hono().route('/addon', addonRoutes(deps))

  /** Linked add-ons are the owner's: they may be on the home network, so they go through the links fetch, not the guarded one. */
  const linkedFetch = async (link: LinkRow, url: string, viewer: Viewer): Promise<Response> => {
    const limits = { timeoutMs: RESOLVE_TIMEOUT_MS, maxBytes: MAX_ANSWER_BYTES }
    return Response.json(await deps.links.addonAnswer(link, url, limits, viewer, options.linkFetch))
  }

  /**
   * The add-ons for everyone, as one member sees them, with the fetch that
   * reaches each: the files add-on in process, linked add-ons through the
   * links fetch, anything else (members' own) through Halo's guarded fetch.
   */
  const everyone = async (c: Context, user: HaloUser): Promise<{ global: Effective[]; ctx: ResolveContext }> => {
    const { key, publicId: keyPublicId } = haloAccessKey(db, deps.secret, user.rowId, deps.now())
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const filesBase = `${origin}/addon/${key}`
    const linked = deps.links.addons()
    const dispatch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith(`${filesBase}/`)) {
        const env: OwnFilesOnly = { lmsOwnFilesOnly: true }
        return files.request(url, { signal: init?.signal ?? null }, env)
      }
      const asked = linked.find(({ link }) => url.startsWith(`${link.url}/`))
      if (asked) return linkedFetch(asked.link, url, { origin, keyPublicId })
      return memberFetch(url, init)
    }) as typeof fetch
    const global: Effective[] = []
    const filesManifest = await dispatch(`${filesBase}/manifest.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then(parseManifest)
      .catch(() => null)
    if (filesManifest) global.push({ id: FILES_ADDON_ID, transportUrl: `${filesBase}/manifest.json`, manifest: filesManifest, position: 0 })
    for (const { link, manifest } of linked) {
      const parsed = parseManifest({ version: '0.0.0', ...manifest, ...(link.logoUrl ? { logo: link.logoUrl } : {}) })
      if (!parsed) continue
      // Off Home for everyone: Halo gets the entry without its catalogues, and the flag so it can say why.
      const entry: Effective = { id: link.publicId, transportUrl: `${link.url}/manifest.json`, manifest: parsed, position: global.length }
      global.push(link.hideCatalogs ? { ...stripHiddenCatalogs({ ...entry, hideCatalogs: true }) } : entry)
    }
    const ctx: ResolveContext = {
      fetch: dispatch,
      timeoutMs: RESOLVE_TIMEOUT_MS,
      onFailure: (route, error, durationMs) => deps.log.debug('Halo add-on failed', { route, addon: error.name, code: error.code, durationMs }),
    }
    return { global, ctx }
  }

  const ownRows = (userId: number) => db.select().from(haloAddons).where(eq(haloAddons.userId, userId)).orderBy(asc(haloAddons.position)).all()

  /**
   * The member's own add-ons plus everyone's, in resolution order. A personal
   * copy of an add-on for everyone is left out: it would ask the same add-on
   * twice. `ownAddons=device` asks for everyone's only; any other value is refused.
   */
  const resolving = async (c: Context<{ Variables: HaloAuthVariables }>): Promise<{ addons: ResolvableAddon[]; ctx: ResolveContext } | null> => {
    const ownAddons = c.req.query('ownAddons')
    if (ownAddons !== undefined && ownAddons !== 'device') return null
    const user = c.get('haloUser')
    const { global, ctx } = await everyone(c, user)
    if (ownAddons === 'device') return { addons: global, ctx }
    const globalUrls = new Set(global.map((a) => a.transportUrl))
    const own = ownRows(user.rowId).map(toEntry).filter((a) => !globalUrls.has(a.transportUrl))
    return { addons: [...global, ...own], ctx }
  }

  const app = new Hono<{ Variables: HaloAuthVariables }>()

  app.get('/health', (c) => c.json({ ok: true }))

  // How this server signs people in: its own sign-in service, on the address Halo used to get here.
  // `deviceSignIn` tells a TV it can sign in with a code approved on a phone (the service's device flow).
  app.get('/auth/config', (c) => {
    const origin = requestOrigin(c.req.header(), new URL(c.req.url).protocol === 'https:', forwardedTrusted(c, deps))
    if (!origin) return c.json({ error: 'bad request' }, 400)
    return c.json({ mode: 'oidc', issuer: SignInService.issuerFor(origin), clientId: HALO_CLIENT_ID, scopes: HALO_SCOPES, deviceSignIn: true })
  })

  const authed = new Hono<{ Variables: HaloAuthVariables }>()
  authed.use('*', auth.middleware())

  authed.get('/auth/me', (c) => {
    const user = c.get('haloUser')
    return c.json({ id: user.publicId, username: user.name, isAdmin: false, createdAt: user.createdAt })
  })

  authed.get('/addons', async (c) => {
    const user = c.get('haloUser')
    const { global } = await everyone(c, user)
    const globalUrls = new Set(global.map((a) => a.transportUrl))
    return c.json({
      // Addresses redacted, as Halo's server does for anyone but an administrator.
      global: global.map((a) => ({ id: a.id, manifest: a.manifest, position: a.position, ...(a.hideCatalogs ? { hideCatalogs: true } : {}) })),
      user: ownRows(user.rowId).map(toEntry).map((a) => markProvidedGlobally(a, globalUrls)).map(stripHiddenCatalogs),
    })
  })

  // The member's whole list, applied as a diff keyed by address: kept entries
  // keep their id, manifest and addedAt; new addresses have their manifest
  // fetched (guarded, all or nothing); left-out addresses are removed.
  authed.put('/addons', async (c) => {
    const body = addonUrlsSchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: z.flattenError(body.error) }, 400)
    const user = c.get('haloUser')
    const urls = body.data
    const present = () => new Set(db.select({ u: haloAddons.transportUrl }).from(haloAddons).where(eq(haloAddons.userId, user.rowId)).all().map((r) => r.u))
    for (let attempt = 0; attempt < ADDON_SAVE_ATTEMPTS; attempt++) {
      const existing = present()
      const resolved = await fetchManifests(urls.filter((u) => !existing.has(u)), { fetch: manifestFetch, timeoutMs: RESOLVE_TIMEOUT_MS })
      if ('error' in resolved) return c.json({ error: resolved.error }, 400)
      const fetched = new Map(resolved.entries.map((e) => [e.transportUrl, e.manifest]))
      const now = Date.now()
      try {
        const rows = db.transaction((tx) => {
          const kept = new Set(tx.select({ u: haloAddons.transportUrl }).from(haloAddons).where(eq(haloAddons.userId, user.rowId)).all().map((r) => r.u))
          // A kept address removed by another save meanwhile: start over and fetch it anew.
          if (urls.some((url) => !fetched.has(url) && !kept.has(url))) throw new AddonListChanged()
          if (urls.length === 0) tx.delete(haloAddons).where(eq(haloAddons.userId, user.rowId)).run()
          else tx.delete(haloAddons).where(and(eq(haloAddons.userId, user.rowId), notInArray(haloAddons.transportUrl, urls))).run()
          urls.forEach((transportUrl, position) => {
            const manifest = fetched.get(transportUrl)
            if (manifest) {
              tx.insert(haloAddons)
                .values({ userId: user.rowId, id: randomUUID(), transportUrl, manifest: JSON.stringify(manifest), position, addedAt: now })
                .onConflictDoUpdate({ target: [haloAddons.userId, haloAddons.transportUrl], set: { manifest: JSON.stringify(manifest), position } })
                .run()
            } else {
              tx.update(haloAddons).set({ position }).where(and(eq(haloAddons.userId, user.rowId), eq(haloAddons.transportUrl, transportUrl))).run()
            }
          })
          return tx.select().from(haloAddons).where(eq(haloAddons.userId, user.rowId)).orderBy(asc(haloAddons.position)).all()
        })
        const { global } = await everyone(c, user)
        const globalUrls = new Set(global.map((a) => a.transportUrl))
        return c.json(rows.map(toEntry).map((a) => markProvidedGlobally(a, globalUrls)).map(stripHiddenCatalogs))
      } catch (err) {
        if (!(err instanceof AddonListChanged)) throw err
      }
    }
    return c.json({ error: 'the addon list changed while it was being saved; try again' }, 409)
  })

  // The add-ons for everyone are managed in the console.
  authed.put('/addons/global', (c) => c.json({ error: 'forbidden' }, 403))
  authed.patch('/addons/global/:id', (c) => c.json({ error: 'forbidden' }, 403))

  authed.patch('/addons/:id', async (c) => {
    const body = addonPatchSchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: z.flattenError(body.error) }, 400)
    const result = db
      .update(haloAddons)
      .set({ hideCatalogs: body.data.hideCatalogs })
      .where(and(eq(haloAddons.userId, c.get('haloUser').rowId), eq(haloAddons.id, c.req.param('id'))))
      .run()
    if (result.changes === 0) return c.json({ error: 'addon not found' }, 404)
    return c.json({ ok: true })
  })

  const posterLinks = (c: HaloContext) => ({
    db,
    secret: deps.secret,
    origin: publicOrigin(c, forwardedTrusted(c, deps)),
    keyPublicId: haloAccessKey(db, deps.secret, c.get('haloUser').rowId, deps.now()).publicId,
  })

  const libraryOf = (c: HaloContext) => {
    const saved = db.select().from(haloLibrary).where(eq(haloLibrary.userId, c.get('haloUser').rowId)).all()
    return withFreshPosters(saved.map(rowToLibraryItem), posterLinks(c))
  }

  // Tombstones included, so every device hears of a removal.
  authed.get('/library', (c) => c.json(libraryOf(c)))

  authed.put('/library', async (c) => {
    const body = librarySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: z.flattenError(body.error) }, 400)
    const userId = c.get('haloUser').rowId
    const latest = latestAcceptedTimestamp()
    try {
      db.transaction((tx) => {
        for (const item of body.data) {
          tx.insert(haloLibrary)
            .values({
              userId,
              id: item.id,
              type: item.type,
              name: item.name,
              poster: item.poster ?? null,
              addedAt: item.addedAt,
              removedAt: item.removedAt ?? null,
              updatedAt: Math.min(item.updatedAt, latest),
            })
            .onConflictDoUpdate({
              target: [haloLibrary.userId, haloLibrary.id],
              set: {
                name: sql`excluded.name`,
                poster: sql`excluded.poster`,
                addedAt: sql`excluded.added_at`,
                removedAt: sql`excluded.removed_at`,
                updatedAt: sql`excluded.updated_at`,
              },
              // Strictly newer wins; a tie keeps what is stored.
              setWhere: sql`excluded.updated_at > ${haloLibrary.updatedAt}`,
            })
            .run()
        }
        tx.delete(haloLibrary).where(and(eq(haloLibrary.userId, userId), lt(haloLibrary.removedAt, Date.now() - TOMBSTONE_KEEP_MS))).run()
        assertStoredWithin(tx.select({ n: count() }).from(haloLibrary).where(and(eq(haloLibrary.userId, userId), isNull(haloLibrary.removedAt))).get()?.n ?? 0)
      })
    } catch (err) {
      if (err instanceof TooMuchSaved) return tooMuch(c)
      throw err
    }
    return c.json(libraryOf(c))
  })

  /** The watch history without removal tombstones, which no app is ever sent. */
  const liveWatchStates = (c: HaloContext) => {
    const saved = db
      .select()
      .from(haloWatchStates)
      .where(and(eq(haloWatchStates.userId, c.get('haloUser').rowId), isNull(haloWatchStates.removedAt)))
      .all()
    return withFreshPosters(saved.map(rowToWatchState), posterLinks(c))
  }

  authed.get('/watch-state', (c) => c.json(liveWatchStates(c)))

  authed.put('/watch-state', async (c) => {
    const body = watchStatesSchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: z.flattenError(body.error) }, 400)
    const userId = c.get('haloUser').rowId
    const latest = latestAcceptedTimestamp()
    try {
      db.transaction((tx) => {
        for (const state of body.data) {
          tx.insert(haloWatchStates)
            .values({
              userId,
              videoId: state.videoId,
              itemId: state.itemId,
              positionSec: state.positionSec,
              durationSec: state.durationSec,
              watched: state.watched,
              name: state.name ?? null,
              poster: state.poster ?? null,
              removedAt: state.removedAt ?? null,
              updatedAt: Math.min(state.updatedAt, latest),
            })
            .onConflictDoUpdate({
              target: [haloWatchStates.userId, haloWatchStates.videoId],
              set: {
                itemId: sql`excluded.item_id`,
                positionSec: sql`excluded.position_sec`,
                durationSec: sql`excluded.duration_sec`,
                watched: sql`excluded.watched`,
                name: sql`excluded.name`,
                poster: sql`excluded.poster`,
                // A newer play over a removal clears it, bringing the video back.
                removedAt: sql`excluded.removed_at`,
                updatedAt: sql`excluded.updated_at`,
              },
              setWhere: sql`excluded.updated_at > ${haloWatchStates.updatedAt}`,
            })
            .run()
        }
        tx.delete(haloWatchStates).where(and(eq(haloWatchStates.userId, userId), lt(haloWatchStates.removedAt, Date.now() - TOMBSTONE_KEEP_MS))).run()
        assertStoredWithin(tx.select({ n: count() }).from(haloWatchStates).where(and(eq(haloWatchStates.userId, userId), isNull(haloWatchStates.removedAt))).get()?.n ?? 0)
      })
    } catch (err) {
      if (err instanceof TooMuchSaved) return tooMuch(c)
      throw err
    }
    return c.json(liveWatchStates(c))
  })

  const settingsOf = (userId: number) => {
    const row = db.select().from(haloSettings).where(eq(haloSettings.userId, userId)).get()
    return row ? { value: JSON.parse(row.value) as Record<string, unknown>, updatedAt: row.updatedAt } : { value: {}, updatedAt: 0 }
  }

  authed.get('/settings', (c) => c.json(settingsOf(c.get('haloUser').rowId)))

  authed.put('/settings', async (c) => {
    const body = settingsSchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: z.flattenError(body.error) }, 400)
    const userId = c.get('haloUser').rowId
    db.insert(haloSettings)
      .values({ userId, value: JSON.stringify(body.data.value), updatedAt: Math.min(body.data.updatedAt, latestAcceptedTimestamp()) })
      .onConflictDoUpdate({
        target: haloSettings.userId,
        set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` },
        setWhere: sql`excluded.updated_at > ${haloSettings.updatedAt}`,
      })
      .run()
    return c.json(settingsOf(userId))
  })

  authed.get('/addon-proxy', async (c) => {
    const target = c.req.query('url')
    if (!target) return c.json({ error: 'url query param required' }, 400)

    const member = c.get('haloUser').publicId
    const retryAfter = proxiedFiles.retryAfter(member)
    if (retryAfter > 0) {
      c.header('Retry-After', String(retryAfter))
      return c.json({ error: 'rate_limited', retryAfter }, 429)
    }
    proxiedFiles.hit(member)

    try {
      // The time limit covers the whole file, so one sent slowly on purpose can't hold a connection open.
      return await memberFetch(target, { signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS) })
    } catch (err) {
      if (err instanceof ProxyTargetError) return c.json({ error: err.message }, 400)
      return c.json({ error: 'upstream fetch failed' }, 502)
    }
  })

  authed.get('/catalog', async (c) => {
    const addon = c.req.query('addon')
    const type = c.req.query('type')
    const id = c.req.query('id')
    if (!addon || !type || !id) return c.json({ error: 'addon, type and id are required' }, 400)
    const extra: Record<string, string> = {}
    for (const [key, value] of Object.entries(c.req.query())) {
      if (key === 'addon' || key === 'type' || key === 'id') continue
      extra[key] = value
    }
    const extraProblem = catalogExtraProblem(extra)
    if (extraProblem) return c.json({ error: extraProblem }, 400)
    // Looked up across every installed add-on, personal copies of everyone's included.
    const user = c.get('haloUser')
    const { global, ctx } = await everyone(c, user)
    const entry = [...global, ...ownRows(user.rowId).map(toEntry)].find((a) => a.id === addon)
    if (!entry) return c.json({ error: 'addon not installed' }, 403)
    try {
      return c.json(await fetchCatalog(entry, type, id, extra, ctx))
    } catch {
      return c.json({ error: 'catalog fetch failed' }, 502)
    }
  })

  authed.get('/meta', async (c) => {
    const type = c.req.query('type')
    const id = c.req.query('id')
    if (!type || !id) return c.json({ error: 'type and id are required' }, 400)
    const r = await resolving(c)
    if (!r) return c.json({ error: OWN_ADDONS_PROBLEM }, 400)
    const res = await resolveMetaWithCast(r.addons, type, id, r.ctx)
    if (!res) return c.json({ error: 'no metadata found' }, 404)
    return c.json(res)
  })

  authed.get('/next-episode', async (c) => {
    const type = c.req.query('type')
    const metaId = c.req.query('metaId')
    const videoId = c.req.query('videoId')
    if (!type || !metaId || !videoId) return c.json({ error: 'type, metaId and videoId are required' }, 400)
    const addonId = c.req.query('addon')
    const bingeGroup = c.req.query('bingeGroup')
    if (bingeGroup !== undefined && bingeGroup.length > MAX_BINGE_GROUP_LENGTH) return c.json({ error: 'bingeGroup too long' }, 400)
    const r = await resolving(c)
    if (!r) return c.json({ error: OWN_ADDONS_PROBLEM }, 400)
    const result = await resolveNextEpisode(r.addons, { type, metaId, videoId, ...(addonId !== undefined && { addonId }), ...(bingeGroup !== undefined && { bingeGroup }) }, r.ctx)
    if (!result) return c.json({ error: 'no metadata found' }, 404)

    const isOwnFile = addonId === FILES_ADDON_ID && bingeGroup !== undefined
    if (!isOwnFile || !result.video || result.stream) return c.json(result)
    // No copy in the same quality: carry on with the closest one rather than stop.
    const filesAddon = r.addons.filter((a) => a.id === FILES_ADDON_ID)
    const own = await resolveStreams(filesAddon, type, result.video.id, r.ctx)
    return c.json({ ...result, stream: closestCopy(own.results.flatMap((x) => x.streams), bingeGroup) })
  })

  authed.get('/streams', async (c) => {
    const type = c.req.query('type')
    const videoId = c.req.query('videoId')
    if (!type || !videoId) return c.json({ error: 'type and videoId are required' }, 400)
    const ranking = streamRankingQuerySchema.safeParse({
      lineMbps: c.req.query('lineMbps'),
      screenHeight: c.req.query('screenHeight'),
      runtimeSeconds: c.req.query('runtimeSeconds'),
    })
    if (!ranking.success) return c.json({ error: 'invalid ranking parameters' }, 400)
    const r = await resolving(c)
    if (!r) return c.json({ error: OWN_ADDONS_PROBLEM }, 400)
    const result = await resolveStreams(r.addons, type, videoId, r.ctx)
    const { lineMbps, runtimeSeconds } = ranking.data
    return c.json(rankStreamResults(result, { lineMbps, runtimeSeconds }))
  })

  authed.get('/subtitles', async (c) => {
    const type = c.req.query('type')
    const videoId = c.req.query('videoId')
    if (!type || !videoId) return c.json({ error: 'type and videoId are required' }, 400)
    const rawSize = c.req.query('videoSize')
    const videoHash = c.req.query('videoHash')
    const filename = c.req.query('filename')
    const query = {
      ...(videoHash !== undefined && { videoHash }),
      ...(rawSize !== undefined && { videoSize: Number(rawSize) }),
      ...(filename !== undefined && { filename }),
    }
    const problem = subtitleQueryProblem(query)
    if (problem) return c.json({ error: problem }, 400)
    const r = await resolving(c)
    if (!r) return c.json({ error: OWN_ADDONS_PROBLEM }, 400)
    return c.json(await resolveSubtitles(r.addons, type, videoId, query, r.ctx))
  })

  authed.get('/capabilities', (c) => {
    const hasTmdb = deps.tmdb.client() !== null
    return c.json({ people: hasTmdb, lookup: hasTmdb, magnets: { enabled: false, cachedOnly: true }, ownAddonsOnDevice: true })
  })

  authed.route('/', peopleRoutes(deps))

  app.route('/', authed)
  app.notFound((c) => c.json({ error: 'not found' }, 404))
  return app
}

/**
 * A synced row's time may not be later than this server's clock: a device
 * whose clock runs fast would otherwise win every conflict. Past times are
 * kept, so a report queued offline loses to what happened since.
 */
function latestAcceptedTimestamp(): number {
  return Date.now()
}

function toEntry(r: typeof haloAddons.$inferSelect): Effective {
  return {
    id: r.id,
    transportUrl: r.transportUrl,
    manifest: JSON.parse(r.manifest) as Manifest,
    position: r.position,
    ...(r.hideCatalogs ? { hideCatalogs: true } : {}),
  }
}

/** Hidden catalogues are left out on the wire; the flag still ships so the app can offer to show them again. */
function stripHiddenCatalogs<T extends AddonEntry>(a: T): T {
  return a.hideCatalogs ? { ...a, manifest: { ...a.manifest, catalogs: [] } } : a
}

/** A member's own entry whose address is also an add-on for everyone. The address decides, not the manifest id. */
function markProvidedGlobally(a: Effective, globalUrls: ReadonlySet<string>): Effective {
  return globalUrls.has(a.transportUrl) ? { ...a, providedGlobally: true } : a
}

function rowToLibraryItem(r: typeof haloLibrary.$inferSelect): LibraryItem {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    ...(r.poster !== null && { poster: r.poster }),
    addedAt: r.addedAt,
    ...(r.removedAt !== null && { removedAt: r.removedAt }),
    updatedAt: r.updatedAt,
  }
}

function rowToWatchState(r: typeof haloWatchStates.$inferSelect): WatchState {
  return {
    videoId: r.videoId,
    itemId: r.itemId,
    positionSec: r.positionSec,
    durationSec: r.durationSec,
    watched: r.watched,
    ...(r.name !== null && { name: r.name }),
    ...(r.poster !== null && { poster: r.poster }),
    updatedAt: r.updatedAt,
  }
}

