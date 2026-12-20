// Copied from Halo (packages/core/src/addon/resolve.ts) at commit 7394a905, licensed GPL-3.0,
// combined here under GPL-3.0 section 13. Keep in step with Halo: the account
// API must resolve and rank exactly as Halo's own server does. Only import
// paths were changed.
import { withoutActionEntries } from './actionEntries.js'
import type { AddonError, NextEpisodeResult, StreamsResult, SubtitlesResult } from '../api/types.js'
import { addonSupportsResource, getCatalog, getMeta, getStreams, getSubtitles, transportBase } from './client.js'
import { parseManifest } from './manifest.js'
import { nextVideo } from './nextVideo.js'
import { addonError, normalizeStreamsResponse, normalizeSubtitlesResponse, safeAddonName } from './normalize.js'
import type { CatalogResponse, Manifest, MetaDetail, MetaPerson, MetaResponse, Stream } from './types.js'

/**
 * Addon resolution: which installed addons to ask, in what order, and how
 * their answers combine. The API server runs this for signed-in users (over
 * its SSRF-guarded fetch) and the on-device backend runs it for people using
 * Halo without an account, so the two cannot drift apart.
 */

/** Per-addon request budget for every resolution call. */
export const RESOLVE_TIMEOUT_MS = 10_000

export const MAX_BINGE_GROUP_LENGTH = 512
const MAX_CATALOG_EXTRAS = 8
const MAX_CATALOG_EXTRA_KEY_LENGTH = 64
const MAX_CATALOG_EXTRA_VALUE_LENGTH = 256
const MAX_SUBTITLE_FILENAME_LENGTH = 1_024

/** An installed addon as resolution needs it: always with its transport URL. */
export interface ResolvableAddon {
  id: string
  transportUrl: string
  manifest: Manifest
}

export type ResolutionRoute = '/streams' | '/subtitles' | '/next-episode'

export interface ResolveContext {
  fetch: typeof fetch
  /** Budget for each addon request. */
  timeoutMs: number
  /** Caller cancellation, combined with each request's own timeout. */
  signal?: AbortSignal
  /** Told about every addon that failed, with its sanitized error. */
  onFailure?: (route: ResolutionRoute, error: AddonError, durationMs: number) => void
}

export interface SubtitleQuery {
  videoHash?: string
  videoSize?: number
  filename?: string
}

/** Why a catalog request's extras are refused, or null when they are fine. */
export function catalogExtraProblem(extra: Record<string, string>): string | null {
  const keys = Object.keys(extra)
  if (keys.length > MAX_CATALOG_EXTRAS) return 'too many extra params'
  if (
    keys.some((key) => key.length > MAX_CATALOG_EXTRA_KEY_LENGTH) ||
    Object.values(extra).some((value) => value.length > MAX_CATALOG_EXTRA_VALUE_LENGTH)
  ) {
    return 'extra param too long'
  }
  return null
}

/** Why a subtitle query is refused, or null when it is fine. */
export function subtitleQueryProblem(query: SubtitleQuery): string | null {
  if (query.videoHash !== undefined && !/^[0-9a-fA-F]{16}$/.test(query.videoHash)) {
    return 'videoHash must be 16 hex chars'
  }
  if (query.videoSize !== undefined && !(Number.isInteger(query.videoSize) && query.videoSize > 0)) {
    return 'videoSize must be a positive integer'
  }
  if (query.filename !== undefined && query.filename.length > MAX_SUBTITLE_FILENAME_LENGTH) return 'filename too long'
  return null
}

/**
 * One catalog from one addon, without the entries that are actions rather than
 * titles. Throws when the addon fails; the caller decides what that means.
 */
export async function fetchCatalog(
  addon: ResolvableAddon,
  type: string,
  id: string,
  extra: Record<string, string>,
  ctx: ResolveContext,
): Promise<CatalogResponse> {
  const response = await getCatalog(addon.transportUrl, type, id, extra, { fetch: ctx.fetch, signal: requestSignal(ctx) })
  return { ...response, metas: withoutActionEntries(response.metas) }
}

/** First addon that can describe this type/id wins; null if none can. */
export async function resolveMeta(
  addons: readonly ResolvableAddon[],
  type: string,
  id: string,
  ctx: ResolveContext,
): Promise<MetaResponse | null> {
  for (const addon of addons) {
    if (!addonSupportsResource(addon.manifest, 'meta', type, id)) continue
    try {
      const res = await getMeta(addon.transportUrl, type, id, { fetch: ctx.fetch, signal: requestSignal(ctx) })
      if (describesTitle(res)) return res
    } catch {
      // Try the next addon that can describe this id.
    }
  }
  return null
}

/**
 * Whether an addon's answer names a title. Addons answer 200 for ids they do
 * not know, with `{ meta: null }`, `{ meta: {} }` or `{}`; that is a miss, so
 * the next addon is asked, and nothing downstream reads fields off a missing
 * meta.
 */
function describesTitle(res: unknown): res is MetaResponse {
  if (typeof res !== 'object' || res === null) return false
  const meta = (res as { meta?: unknown }).meta
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return false
  const id = (meta as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0
}

/**
 * Addons that answer an IMDb id with a pictured cast (`app_extras.cast`),
 * by manifest id. The TMDB addon does, though its manifest only claims its
 * own `tmdb:` ids, so resolution would never otherwise ask it.
 */
const PICTURED_CAST_ADDONS: ReadonlySet<string> = new Set(['tmdb-addon'])
const IMDB_ID = /^tt\d{1,10}$/
const MAX_CAST = 40
const MAX_CAST_TEXT = 200
const MAX_PHOTO_URL = 1_000

/**
 * The title page's meta: `resolveMeta`, plus the cast with photos from an
 * installed TMDB addon when the answering addon sent none (Cinemeta sends
 * names only). Both requests run at once; the cast is best-effort, so its
 * failure never fails the meta.
 */
export async function resolveMetaWithCast(
  addons: readonly ResolvableAddon[],
  type: string,
  id: string,
  ctx: ResolveContext,
): Promise<MetaResponse | null> {
  const castSource = IMDB_ID.test(id)
    ? addons.find((a) => PICTURED_CAST_ADDONS.has(a.manifest.id) && addonSupportsResource(a.manifest, 'meta', type))
    : undefined
  const [res, cast] = await Promise.all([
    resolveMeta(addons, type, id, ctx),
    castSource ? fetchPicturedCast(castSource, type, id, ctx) : Promise.resolve(null),
  ])
  if (!res || !cast || hasPicturedCast(res.meta)) return res
  return { ...res, meta: { ...res.meta, app_extras: { ...res.meta.app_extras, cast } } }
}

function hasPicturedCast(meta: MetaDetail): boolean {
  return (meta.app_extras?.cast ?? []).some((person) => Boolean(person.photo))
}

async function fetchPicturedCast(
  addon: ResolvableAddon,
  type: string,
  id: string,
  ctx: ResolveContext,
): Promise<MetaPerson[] | null> {
  try {
    const res = await getMeta(addon.transportUrl, type, id, { fetch: ctx.fetch, signal: requestSignal(ctx) })
    return sanitizeCast(res?.meta?.app_extras?.cast)
  } catch {
    return null
  }
}

/** Addon output is untrusted: names and parts as bounded text, photos only as https URLs. */
export function sanitizeCast(raw: unknown): MetaPerson[] | null {
  if (!Array.isArray(raw)) return null
  const cast: MetaPerson[] = []
  for (const entry of raw) {
    if (cast.length >= MAX_CAST) break
    if (!entry || typeof entry !== 'object') continue
    const { name, character, photo, tmdbId, id } = entry as Record<string, unknown>
    const cleanName = boundedText(name)
    if (!cleanName) continue
    const person: MetaPerson = { name: cleanName }
    const part = boundedText(character)
    if (part) person.character = part
    const picture = httpsUrl(photo)
    if (picture) person.photo = picture
    // The TMDB addon sends its person id as `id`; a server that sanitized the
    // cast already sends `tmdbId`, which wins.
    const personId = positiveSafeInteger(tmdbId) ?? positiveSafeInteger(id)
    if (personId !== null) person.tmdbId = personId
    cast.push(person)
  }
  return cast.some((person) => person.photo) ? cast : null
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function boundedText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && text.length <= MAX_CAST_TEXT ? text : null
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_PHOTO_URL) return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

/** Asks every stream-capable addon at once; playable streams grouped by addon, plus each failure. */
export async function resolveStreams(
  addons: readonly ResolvableAddon[],
  type: string,
  videoId: string,
  ctx: ResolveContext,
): Promise<StreamsResult> {
  const capable = addons.filter((a) => addonSupportsResource(a.manifest, 'stream', type, videoId))
  const startedAt = capable.map(() => Date.now())
  const settled = await Promise.allSettled(
    capable.map(async (a) => {
      const res = await getStreams(a.transportUrl, type, videoId, { fetch: ctx.fetch, signal: requestSignal(ctx) })
      return normalizeStreamsResponse(res)
    }),
  )
  const result: StreamsResult = { results: [], errors: [] }
  settled.forEach((r, i) => {
    const a = capable[i]!
    if (r.status === 'fulfilled') {
      if (r.value.length > 0) result.results.push({ addon: { id: a.id, name: safeAddonName(a.manifest.name) }, streams: r.value })
      return
    }
    const error = addonError(a.id, a.manifest.name, r.reason)
    result.errors.push(error)
    reportFailure(ctx, '/streams', error, Date.now() - startedAt[i]!)
  })
  return result
}

/** Asks every subtitle-capable addon at once. `hashMatched` is true iff a video hash was sent. */
export async function resolveSubtitles(
  addons: readonly ResolvableAddon[],
  type: string,
  videoId: string,
  query: SubtitleQuery,
  ctx: ResolveContext,
): Promise<SubtitlesResult> {
  const capable = addons.filter((a) => addonSupportsResource(a.manifest, 'subtitles', type, videoId))
  const startedAt = capable.map(() => Date.now())
  const settled = await Promise.allSettled(
    capable.map(async (a) => {
      const res = await getSubtitles(a.transportUrl, type, videoId, query, { fetch: ctx.fetch, signal: requestSignal(ctx) })
      return normalizeSubtitlesResponse(res)
    }),
  )
  const result: SubtitlesResult = { results: [], errors: [], hashMatched: query.videoHash !== undefined }
  settled.forEach((r, i) => {
    const a = capable[i]!
    if (r.status === 'fulfilled') {
      result.results.push({ addon: { id: a.id, name: safeAddonName(a.manifest.name) }, subtitles: r.value })
      return
    }
    const error = addonError(a.id, a.manifest.name, r.reason)
    result.errors.push(error)
    reportFailure(ctx, '/subtitles', error, Date.now() - startedAt[i]!)
  })
  return result
}

export interface NextEpisodeQuery {
  type: string
  metaId: string
  videoId: string
  /** The addon that served the current stream. */
  addonId?: string
  /** The current stream's bingeGroup. */
  bingeGroup?: string
}

/**
 * Binge continuation: the episode after `videoId` in `metaId`'s ordering,
 * plus, when the addon that served the current stream is still installed,
 * that addon's stream for the next episode with the same bingeGroup.
 * Matching is Stremio's rule exactly: same addon, exact group equality, no
 * fuzzy tier. `stream: null` means "fall back to the stream picker". Returns
 * null when no addon can describe the title at all.
 */
export async function resolveNextEpisode(
  addons: readonly ResolvableAddon[],
  query: NextEpisodeQuery,
  ctx: ResolveContext,
): Promise<NextEpisodeResult | null> {
  const meta = await resolveMeta(addons, query.type, query.metaId, ctx)
  if (!meta) return null
  const next = nextVideo(meta.meta.videos ?? [], query.videoId)
  if (!next) return { video: null, stream: null }

  // A missing addon id is benign: the addon was uninstalled mid-playback.
  // The next episode is still reported, just without a matched stream.
  const entry = query.addonId ? addons.find((a) => a.id === query.addonId) : undefined
  let stream: Stream | null = null
  if (entry && query.bingeGroup && addonSupportsResource(entry.manifest, 'stream', query.type, next.id)) {
    const startedAt = Date.now()
    try {
      const res = await getStreams(entry.transportUrl, query.type, next.id, { fetch: ctx.fetch, signal: requestSignal(ctx) })
      stream = normalizeStreamsResponse(res).find((s) => s.behaviorHints?.bingeGroup === query.bingeGroup) ?? null
    } catch (reason) {
      // Best-effort: an unreachable addon degrades to the picker, not a failure.
      reportFailure(ctx, '/next-episode', addonError(entry.id, entry.manifest.name, reason), Date.now() - startedAt)
    }
  }
  return { video: next, stream }
}

export interface ResolvedManifest {
  transportUrl: string
  manifest: Manifest
}

/**
 * Fetches and validates the manifest for every URL, all-or-nothing: the
 * entries, or the first URL whose manifest could not be fetched or is
 * invalid. Fetches run concurrently. Without `timeoutMs` a fetch is bounded
 * only by `fetch` itself.
 */
export async function fetchManifests(
  urls: readonly string[],
  opts: { fetch: (url: string, init?: RequestInit) => Promise<Response>; timeoutMs?: number },
): Promise<{ entries: ResolvedManifest[] } | { error: string }> {
  const results = await Promise.all(
    urls.map(async (transportUrl) => {
      try {
        const manifestUrl = `${transportBase(transportUrl)}/manifest.json`
        const res =
          opts.timeoutMs === undefined
            ? await opts.fetch(manifestUrl)
            : await opts.fetch(manifestUrl, { signal: AbortSignal.timeout(opts.timeoutMs) })
        if (!res.ok) return { transportUrl, manifest: null }
        return { transportUrl, manifest: parseManifest(await res.json()) }
      } catch {
        return { transportUrl, manifest: null }
      }
    }),
  )
  const failed = results.find((r) => r.manifest === null)
  if (failed) return { error: `could not fetch a valid manifest for ${failed.transportUrl}` }
  return { entries: results.map((r) => ({ transportUrl: r.transportUrl, manifest: r.manifest! })) }
}

function requestSignal(ctx: ResolveContext): AbortSignal {
  const timeout = AbortSignal.timeout(ctx.timeoutMs)
  return ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
}

function reportFailure(ctx: ResolveContext, route: ResolutionRoute, error: AddonError, durationMs: number): void {
  try {
    ctx.onFailure?.(route, error, durationMs)
  } catch {
    // Observability must never turn an addon failure into a resolution failure.
  }
}
