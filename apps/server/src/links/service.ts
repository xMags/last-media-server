import { and, asc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { openText } from '../auth/crypto.js'
import type { Db } from '../db/client.js'
import { linkedServices } from '../db/schema.js'
import type { Logger } from '../log.js'
import { AnswerCache, type FetchLike, LinkError, type LinkRequest, type Resolve, TtlCache, fetchJson, isHomeService, openAnswer } from './http.js'
import { type MediaRequest, mediaRequestHeaders, relayCover, relayMedia, relaySubtitle } from './relay.js'
import { type RelayTarget, type RelayViewer, relayAnswer, relayStreams, relaySubtitles, withoutEmbeddedStreams } from './relayLinks.js'

export const LINK_TOKEN_PURPOSE = 'link-token'
/** Who an add-on's streams are for: the access key they came with, and where this server is for them. */
export type Viewer = Pick<RelayViewer, 'origin' | 'keyPublicId'>
/** How long a linked service gets to start sending a song or video, or to send a whole cover or subtitle. */
const MEDIA_TIMEOUT_MS = 30_000

export type LinkRow = typeof linkedServices.$inferSelect

// ---- What we accept from other services ----------------------------------

const Http = z.string().max(16_384).refine((u) => /^https?:\/\//i.test(u), 'http(s) only')
const Text = (max: number) => z.string().max(max)

/** A catalogue as an add-on declares it; its other fields (extra, genres, ...) are passed on to apps as they are. */
const AddonCatalog = z.looseObject({ type: Text(64), id: Text(256), name: Text(256).optional() })

/** What an add-on tells about its settings page; only these two hints are kept. */
const BehaviorHints = z.object({ configurable: z.boolean().optional(), configurationRequired: z.boolean().optional() }).partial()

export const AddonManifest = z.object({
  id: Text(256),
  name: Text(256),
  version: Text(64).optional(),
  description: Text(2000).optional().catch(undefined),
  logo: Http.optional().catch(undefined),
  behaviorHints: BehaviorHints.optional().catch(undefined),
  types: z.array(Text(64)).max(50).default([]),
  idPrefixes: z.array(Text(64)).max(50).optional(),
  resources: z
    .array(z.union([Text(64), z.object({ name: Text(64), types: z.array(Text(64)).max(50).optional(), idPrefixes: z.array(Text(64)).max(50).optional() })]))
    .max(50),
  catalogs: z.array(AddonCatalog).max(100).default([]),
})
export type AddonManifest = z.infer<typeof AddonManifest>
export type AddonCatalog = z.infer<typeof AddonCatalog>

/** What a linked add-on is asked for: everything an app could want from it. */
const PASSED_ON = ['catalog', 'meta', 'stream', 'subtitles']

/**
 * Title details follow Halo's own resolution rules (packages/core addon/resolve.ts),
 * so a title looks the same whether Halo asks the add-ons itself or through this server:
 * the first add-on that describes the id wins, and the TMDB add-on, asked by IMDb id
 * though its manifest claims only `tmdb:` ids, adds a cast with photos when the answer has none.
 */
const PICTURED_CAST_ADDONS: ReadonlySet<string> = new Set(['tmdb-addon'])
const IMDB_ID = /^tt\d{1,10}$/
const MAX_CAST = 40
const MAX_CAST_TEXT = 200
const MAX_PHOTO_URL = 1_000

/** Halo's limits on catalogue extras, so a request Halo would refuse is refused here too. */
export function catalogExtraProblem(extra: Record<string, string>): string | null {
  const keys = Object.keys(extra)
  if (keys.length > 8) return 'too many extra params'
  if (keys.some((k) => k.length > 64) || Object.values(extra).some((v) => v.length > 256)) return 'extra param too long'
  return null
}

/** Whether an answer names a title. Add-ons answer 200 with `{ meta: null }` or `{}` for ids they don't know: a miss. */
function describesTitle(res: unknown): res is { meta: Record<string, unknown> } {
  if (typeof res !== 'object' || res === null) return false
  const meta = (res as { meta?: unknown }).meta
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return false
  const id = (meta as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0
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

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

interface CastMember {
  name: string
  character?: string
  photo?: string
  tmdbId?: number
}

/** A cast from another service as bounded text and https photos; null unless someone has a photo. */
export function sanitizeCast(raw: unknown): CastMember[] | null {
  if (!Array.isArray(raw)) return null
  const cast: CastMember[] = []
  for (const entry of raw) {
    if (cast.length >= MAX_CAST) break
    if (!entry || typeof entry !== 'object') continue
    const { name, character, photo, tmdbId, id } = entry as Record<string, unknown>
    const cleanName = boundedText(name)
    if (!cleanName) continue
    const person: CastMember = { name: cleanName }
    const part = boundedText(character)
    if (part) person.character = part
    const picture = httpsUrl(photo)
    if (picture) person.photo = picture
    const personId = positiveSafeInteger(tmdbId) ?? positiveSafeInteger(id)
    if (personId !== null) person.tmdbId = personId
    cast.push(person)
  }
  return cast.some((p) => p.photo) ? cast : null
}

function hasPicturedCast(meta: Record<string, unknown>): boolean {
  const cast = (meta.app_extras as { cast?: unknown } | undefined)?.cast
  return Array.isArray(cast) && cast.some((p) => Boolean((p as { photo?: unknown } | null)?.photo))
}

const Subtitle = z.object({ id: Text(512), url: Http, lang: Text(64) })
const Stream = z.object({
  url: Http,
  name: Text(4096).optional(),
  title: Text(4096).optional(),
  description: Text(4096).optional(),
  subtitles: z.array(z.unknown()).max(200).optional(),
  behaviorHints: z
    .object({
      filename: Text(1024).optional(),
      videoSize: z.number().int().positive().optional(),
      bingeGroup: Text(512).optional(),
      notWebReady: z.boolean().optional(),
      proxyHeaders: z.unknown().optional(),
    })
    .partial()
    .optional(),
})

const ProviderTrack = z.object({
  sourceUrl: Http,
  title: Text(1024).optional(),
  artist: Text(1024).optional(),
  album: Text(1024).optional(),
  durationMs: z.number().nonnegative().optional(),
  artworkUrl: Text(16_384).optional(),
  provider: Text(128).optional(),
  catalogId: Text(256).optional(),
  albumCatalogId: Text(256).optional(),
  artistCatalogId: Text(256).optional(),
})
export type ProviderTrack = z.infer<typeof ProviderTrack>

/** Keeps the entries that parse; one bad entry doesn't sink the list. */
function each<T>(schema: z.ZodType<T>, list: unknown, max: number): T[] {
  if (!Array.isArray(list)) return []
  const out: T[] = []
  for (const item of list.slice(0, max)) {
    const r = schema.safeParse(item)
    if (r.success) out.push(r.data)
  }
  return out
}

/** Whether an add-on's manifest says it answers `resource` for this type and id (any id when left out). */
export function addonServes(m: Pick<AddonManifest, 'types' | 'idPrefixes' | 'resources'>, resource: string, type: string, id?: string): boolean {
  for (const r of m.resources) {
    const name = typeof r === 'string' ? r : r.name
    if (name !== resource) continue
    const types = typeof r === 'string' ? m.types : (r.types ?? m.types)
    const prefixes = typeof r === 'string' ? m.idPrefixes : (r.idPrefixes ?? m.idPrefixes)
    if (!types.includes(type)) continue
    if (id !== undefined && prefixes && prefixes.length && !prefixes.some((p) => id.startsWith(p))) continue
    return true
  }
  return false
}

/** Accepts a manifest address or a bare base address; returns the base. */
export function addonBase(input: string): string {
  return input.trim().replace(/\/manifest\.json$/i, '').replace(/\/+$/, '')
}

// ---- The service -----------------------------------------------------------

export interface LinkDeps {
  db: Db
  secret: Buffer
  log: Logger
  now: () => Date
  /** For tests. Left out, fetchJson picks a fetch that suits where the service is. */
  fetch?: FetchLike
  /** For tests: looks up a host's addresses. */
  resolve?: Resolve
}

export class LinkedServices {
  /** Which linked provider a foreign track link came from. */
  private owners = new TtlCache<number>(6 * 60 * 60 * 1000, 20_000)
  /** Where linked songs are, without keys; addresses a service signs for a while outlast this. */
  private songAddresses = new TtlCache<{ linkId: number; address: string }>(5 * 60 * 1000, 2000)
  private streams = new AnswerCache<unknown>(60 * 1000)
  private catalogs = new AnswerCache<unknown>(5 * 60 * 1000)
  private metas = new AnswerCache<{ meta: Record<string, unknown> } | null>(10 * 60 * 1000)
  /** When each add-on without a stored manifest was last asked for one. */
  private manifestTries = new Map<number, number>()

  constructor(private readonly deps: LinkDeps) {}

  /** Enabled services of a kind, in the owner's order: the order add-ons are asked in. */
  enabled(kind: 'addon' | 'provider'): LinkRow[] {
    return this.deps.db
      .select()
      .from(linkedServices)
      .where(and(eq(linkedServices.kind, kind), eq(linkedServices.enabled, true)))
      .orderBy(asc(linkedServices.position), asc(linkedServices.createdAt), asc(linkedServices.id))
      .all()
  }

  /**
   * Fetches the manifest of any enabled add-on that has none stored yet (the built-in
   * ones are added before the server has been online). Each is retried at most every
   * ten minutes, so an add-on that is down costs nothing between tries. With `all`
   * (once at start), every enabled add-on's manifest is fetched again, so a new
   * version, logo or description shows up; one that can't be reached keeps the old.
   */
  async fillManifests(opts: { all?: boolean } = {}): Promise<void> {
    const now = this.deps.now().getTime()
    const missing = this.enabled('addon').filter((l) => (opts.all || !l.manifest) && now - (this.manifestTries.get(l.id) ?? 0) > 10 * 60 * 1000)
    await Promise.all(
      missing.map(async (link) => {
        this.manifestTries.set(link.id, now)
        try {
          const { manifest } = await this.probeAddon(link.url, link)
          this.deps.db.update(linkedServices).set({ manifest: JSON.stringify(manifest), lastError: null, lastCheckAt: this.deps.now() }).where(eq(linkedServices.id, link.id)).run()
          this.manifestTries.delete(link.id)
        } catch (err) {
          if (!link.manifest) this.note(link, err instanceof LinkError ? err.message : 'The service could not be read.')
        }
      }),
    )
  }

  /** Enabled add-ons with the manifest they were linked with. */
  addons(): Array<{ link: LinkRow; manifest: AddonManifest }> {
    const out: Array<{ link: LinkRow; manifest: AddonManifest }> = []
    for (const link of this.enabled('addon')) {
      const manifest = parseManifest(link)
      if (manifest) out.push({ link, manifest })
    }
    return out
  }

  // -- Catalogues and title details: passed on in the Halo add-on --

  /** One catalogue of one linked add-on, as it answered; null when it can't be had. */
  async addonCatalog(linkPublicId: string, type: string, catalogId: string, extra: Record<string, string>): Promise<{ metas: unknown[] } | null> {
    const found = this.addons().find((a) => a.link.publicId === linkPublicId)
    if (!found || found.link.hideCatalogs || !found.manifest.catalogs.some((c) => c.type === type && c.id === catalogId)) return null
    const pairs = Object.entries(extra).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    const url = `${found.link.url}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}${pairs.length ? `/${pairs.join('&')}` : ''}.json`
    const cached = this.catalogs.get(url)
    const raw = cached ?? (await this.ask(found.link, url, { timeoutMs: 10_000 }))
    if (raw === null) return null
    if (!cached) this.catalogs.set(url, raw)
    const metas = (raw as { metas?: unknown }).metas
    return { metas: Array.isArray(metas) ? metas.filter((m) => typeof m === 'object' && m !== null && typeof (m as { id?: unknown }).id === 'string').slice(0, 500) : [] }
  }

  /** A title's details from the linked add-ons, by Halo's rules (see PICTURED_CAST_ADDONS); null when none describes it. */
  async addonMeta(type: string, id: string): Promise<{ meta: Record<string, unknown> } | null> {
    const key = `${type}\n${id}`
    const hit = this.metas.get(key)
    if (hit !== undefined) return hit
    const addons = this.addons()
    const castSource = IMDB_ID.test(id)
      ? addons.find((a) => PICTURED_CAST_ADDONS.has(a.manifest.id) && addonServes(a.manifest, 'meta', type))
      : undefined
    const metaUrl = (link: LinkRow) => `${link.url}/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`
    const first = async () => {
      for (const a of addons) {
        if (!addonServes(a.manifest, 'meta', type, id)) continue
        const res = await this.ask(a.link, metaUrl(a.link), { timeoutMs: 10_000 })
        if (describesTitle(res)) return a.link.relayed ? { ...res, meta: withoutEmbeddedStreams(res.meta) } : res
      }
      return null
    }
    const [res, cast] = await Promise.all([
      first(),
      castSource ? this.ask(castSource.link, metaUrl(castSource.link), { timeoutMs: 10_000 }).then((r) => sanitizeCast((r as { meta?: { app_extras?: { cast?: unknown } } } | null)?.meta?.app_extras?.cast)) : Promise.resolve(null),
    ])
    let out = res
    if (res && cast && !hasPicturedCast(res.meta)) {
      out = { ...res, meta: { ...res.meta, app_extras: { ...(res.meta.app_extras as object | undefined), cast } } }
    }
    // Misses are remembered too, briefly, so an unknown id doesn't ask every add-on again at once.
    this.metas.set(key, out)
    return out
  }

  token(link: LinkRow): string | null {
    return link.tokenEnc ? openText(this.deps.secret, LINK_TOKEN_PURPOSE, link.tokenEnc) : null
  }

  /** Records whether the service answered, so the console can show it; writes only when something changed. */
  private note(link: LinkRow, error: string | null): void {
    const last = link.lastCheckAt?.getTime() ?? 0
    if (link.lastError === error && this.deps.now().getTime() - last < 60_000) return
    this.deps.db.update(linkedServices).set({ lastError: error, lastCheckAt: this.deps.now() }).where(eq(linkedServices.id, link.id)).run()
    link.lastError = error
  }

  /**
   * Whether the service was on the home network when the owner linked it. Kept rather than
   * looked up each time: whoever runs a public service's DNS could otherwise point its name
   * at the home network later, and have this server make requests there.
   */
  private async isOnHomeNetwork(link: LinkRow): Promise<boolean> {
    if (link.onHomeNetwork !== null) return link.onHomeNetwork

    // Linked before this was kept: decided once, now.
    const found = await isHomeService(link.url, this.deps.resolve)
    if (found === null) return false
    this.deps.db.update(linkedServices).set({ onHomeNetwork: found }).where(eq(linkedServices.id, link.id)).run()
    link.onHomeNetwork = found
    return found
  }

  /** One request to a linked service, which reaches the home network only if the service was linked there. */
  async fetchFrom(link: LinkRow, url: string, req: LinkRequest = {}, doFetch: FetchLike | undefined = this.deps.fetch): Promise<unknown> {
    const onHomeNetwork = await this.isOnHomeNetwork(link)
    return fetchJson(url, { ...req, onHomeNetwork, resolve: this.deps.resolve }, doFetch)
  }

  /** Runs one request against a service, recording the outcome; failures become null, never errors for the caller. */
  private async ask(link: LinkRow, url: string, req: LinkRequest = {}): Promise<unknown | null> {
    try {
      const out = await this.fetchFrom(link, url, req)
      this.note(link, null)
      return out
    } catch (err) {
      const message = err instanceof LinkError ? err.message : 'The service could not be read.'
      this.note(link, message)
      this.deps.log.debug('Linked service failed', { name: link.name, error: message })
      return null
    }
  }

  // -- Checking a service before it is saved, or a saved one (`link`) again --

  async probeAddon(input: string, link?: LinkRow): Promise<{ base: string; manifest: AddonManifest; onHomeNetwork: boolean }> {
    const base = addonBase(input)
    const { raw, onHomeNetwork } = await this.probe(base, '/manifest.json', {}, link)
    const parsed = AddonManifest.safeParse(raw)
    if (!parsed.success) throw new LinkError("That address doesn't serve an add-on manifest.")
    const serves = parsed.data.resources.some((r) => PASSED_ON.includes(typeof r === 'string' ? r : r.name))
    if (!serves) throw new LinkError('That add-on offers nothing this server can pass on.')
    return { base, manifest: parsed.data, onHomeNetwork }
  }

  async probeProvider(input: string, token: string | null, link?: LinkRow): Promise<{ base: string; name: string; onHomeNetwork: boolean }> {
    const base = input.trim().replace(/\/+$/, '')
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
    const { raw, onHomeNetwork } = await this.probe(base, '/v1/providers', headers, link)
    const providers = (raw as { providers?: Array<{ name?: unknown }> } | null)?.providers
    const name = Array.isArray(providers) && typeof providers[0]?.name === 'string' ? providers[0].name : new URL(base).host
    return { base, name: String(name).slice(0, 64), onHomeNetwork }
  }

  /** Asks an address what it is. Where a new one is gets decided here, for the service to be saved with. */
  private async probe(base: string, path: string, headers: Record<string, string>, link?: LinkRow): Promise<{ raw: unknown; onHomeNetwork: boolean }> {
    const { resolve } = this.deps
    const onHomeNetwork = link ? await this.isOnHomeNetwork(link) : ((await isHomeService(base, resolve)) ?? false)
    const raw = await fetchJson(`${base}${path}`, { timeoutMs: 10_000, headers, onHomeNetwork, resolve }, this.deps.fetch)
    return { raw, onHomeNetwork }
  }

  // -- Video: merged into the Halo add-on --

  async addonStreams(type: string, id: string, viewer: Viewer): Promise<Array<z.infer<typeof Stream> & { subtitles?: z.infer<typeof Subtitle>[] }>> {
    const out = await Promise.all(
      this.enabled('addon').map(async (link) => {
        const m = parseManifest(link)
        if (!m || !addonServes(m, 'stream', type, id)) return []
        const url = `${link.url}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`
        const cached = this.streams.get(url)
        const raw = cached ?? (await this.ask(link, url))
        if (raw && !cached) this.streams.set(url, raw)
        const found = (raw as { streams?: unknown } | null)?.streams
        const streams = link.relayed && Array.isArray(found) ? relayStreams(found, this.viewerOf(link, viewer)) : found
        return each(Stream, streams, 50).map((s) => ({
          ...s,
          name: [link.name, s.name].filter(Boolean).join('\n'),
          subtitles: each(Subtitle, s.subtitles, 200),
        }))
      }),
    )
    return out.flat()
  }

  async addonSubtitles(type: string, id: string, extra: Record<string, string>, viewer: Viewer): Promise<z.infer<typeof Subtitle>[]> {
    if (catalogExtraProblem(extra)) return []
    // Rebuilt from parsed pairs, each encoded, so nothing in it can change the add-on address's path or query.
    const pairs = Object.entries(extra).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    const tail = pairs.length ? `/${pairs.join('&')}` : ''
    const out = await Promise.all(
      this.enabled('addon').map(async (link) => {
        const m = parseManifest(link)
        if (!m || !addonServes(m, 'subtitles', type, id)) return []
        const raw = await this.ask(link, `${link.url}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}${tail}.json`)
        const found = (raw as { subtitles?: unknown } | null)?.subtitles
        const subtitles = link.relayed && Array.isArray(found) ? relaySubtitles(found, this.viewerOf(link, viewer)) : found
        return each(Subtitle, subtitles, 200)
      }),
    )
    return out.flat()
  }

  /** Any answer of a linked add-on, for an app that asks it through this server. */
  async addonAnswer(link: LinkRow, url: string, req: LinkRequest, viewer: Viewer, doFetch?: FetchLike): Promise<unknown> {
    const answer = await this.fetchFrom(link, url, req, doFetch)
    return link.relayed ? relayAnswer(answer, this.viewerOf(link, viewer)) : answer
  }

  private viewerOf(link: LinkRow, viewer: Viewer): RelayViewer {
    return { ...viewer, secret: this.deps.secret, linkPublicId: link.publicId }
  }

  /** What a relayed address leads to, passed on through this server; null when its add-on is paused or removed. */
  async openRelayed(target: RelayTarget, request: MediaRequest): Promise<Response | null> {
    const link = this.enabled('addon').find((l) => l.publicId === target.linkPublicId)
    if (!link) return null
    if (target.kind === 'video') return this.openPlayable(link, target.url, target.headers, request)

    const untilDone = AbortSignal.any([AbortSignal.timeout(MEDIA_TIMEOUT_MS), request.signal])
    return relaySubtitle(await this.openMedia(link, target.url, { accept: '*/*' }, untilDone))
  }

  // -- Music: merged into the Last Music Player provider --

  private providerHeaders(link: LinkRow): Record<string, string> {
    const token = this.token(link)
    return token ? { authorization: `Bearer ${token}` } : {}
  }

  private remember(link: LinkRow, tracks: ProviderTrack[]): ProviderTrack[] {
    for (const t of tracks) this.owners.set(t.sourceUrl, link.id)
    return tracks
  }

  private tracksFrom(link: LinkRow, raw: unknown, max = 50): ProviderTrack[] {
    return this.remember(link, each(ProviderTrack, (raw as { results?: unknown } | null)?.results, max))
  }

  async providerSearch(q: string): Promise<Array<{ link: LinkRow; tracks: ProviderTrack[] }>> {
    return Promise.all(
      this.enabled('provider').map(async (link) => ({
        link,
        tracks: this.tracksFrom(link, await this.ask(link, `${link.url}/v1/search?q=${encodeURIComponent(q)}`, { timeoutMs: 10_000, headers: this.providerHeaders(link) })),
      })),
    )
  }

  /** Linked providers to ask about a foreign link, the one it came from first. */
  private candidates(sourceUrl: string): LinkRow[] {
    const links = this.enabled('provider')
    const known = this.owners.get(sourceUrl)
    return [...links.filter((l) => l.id === known), ...links.filter((l) => l.id !== known)]
  }

  /** The linked provider a foreign track link belongs to, if any has been seen handing it out. */
  owner(sourceUrl: string): LinkRow | null {
    const known = this.owners.get(sourceUrl)
    return this.enabled('provider').find((l) => l.id === known) ?? null
  }

  async providerRelated(sourceUrl: string): Promise<{ link: LinkRow; tracks: ProviderTrack[] } | null> {
    const link = this.owner(sourceUrl)
    if (!link) return null
    const raw = await this.ask(link, `${link.url}/v1/related?sourceUrl=${encodeURIComponent(sourceUrl)}`, { timeoutMs: 10_000, headers: this.providerHeaders(link) })
    return { link, tracks: this.tracksFrom(link, raw) }
  }

  /** Asks the provider the link came from, then the others, until one knows it. */
  async providerResolve(sourceUrl: string): Promise<{ link: LinkRow; track: ProviderTrack | null; streamUrl: string | null } | null> {
    for (const link of this.candidates(sourceUrl)) {
      const raw = (await this.ask(link, `${link.url}/v1/resolve`, { method: 'POST', body: { url: sourceUrl }, timeoutMs: 10_000, headers: this.providerHeaders(link) })) as {
        result?: unknown
        results?: unknown
      } | null
      if (!raw || typeof raw !== 'object') continue
      const result = raw.result && typeof raw.result === 'object' ? (raw.result as { streamUrl?: unknown }) : null
      const track = this.tracksFrom(link, raw, 1)[0] ?? (result ? (ProviderTrack.safeParse(result).data ?? null) : null)
      if (!track && !result) continue
      this.owners.set(sourceUrl, link.id)
      const streamUrl = typeof result?.streamUrl === 'string' && /^https?:\/\//i.test(result.streamUrl) ? result.streamUrl : null
      return { link, track, streamUrl }
    }
    return null
  }

  async providerImport(url: string): Promise<{ link: LinkRow; tracks: ProviderTrack[] } | null> {
    for (const link of this.enabled('provider')) {
      const raw = await this.ask(link, `${link.url}/v1/import-album`, { method: 'POST', body: { url }, timeoutMs: 15_000, headers: this.providerHeaders(link) })
      const tracks = this.tracksFrom(link, raw, 1000)
      if (tracks.length) return { link, tracks }
    }
    return null
  }

  async providerLyrics(sourceUrl: string, query: string): Promise<unknown | null> {
    const link = this.owner(sourceUrl)
    if (!link) return null
    return this.ask(link, `${link.url}/v1/lyrics?${query}`, { timeoutMs: 10_000, headers: this.providerHeaders(link) })
  }

  /**
   * A linked song, passed on through this server, so an app sees neither the service's address
   * nor its key; null when no linked service has it.
   */
  async openSong(sourceUrl: string, request: MediaRequest): Promise<Response | null> {
    // An app asks again for every jump within a song, so where it is gets remembered for a while.
    const known = this.songAddresses.get(sourceUrl)
    const knownLink = this.enabled('provider').find((l) => l.id === known?.linkId)
    if (known && knownLink) {
      const song = await this.relaySongFrom(knownLink, known.address, request).catch(() => null)
      if (song) return song
    }

    const found = await this.songAddress(sourceUrl)
    if (!found) return null
    this.songAddresses.set(sourceUrl, { linkId: found.link.id, address: found.address })
    return this.relaySongFrom(found.link, found.address, request)
  }

  /** Where a linked song is, without the service's key: its own stream address, or one on another host (a CDN, say). */
  private async songAddress(sourceUrl: string): Promise<{ link: LinkRow; address: string } | null> {
    const found = await this.providerResolve(sourceUrl)
    if (!found) return null
    const address = found.streamUrl ?? `${found.link.url}/v1/stream/remote?url=${encodeURIComponent(sourceUrl)}`
    return { link: found.link, address }
  }

  private async relaySongFrom(link: LinkRow, address: string, request: MediaRequest): Promise<Response | null> {
    // The key goes only to the server it belongs to.
    const isOwnAddress = URL.parse(address)?.origin === new URL(link.url).origin
    return this.openPlayable(link, isOwnAddress ? withToken(address, this.token(link)) : address, {}, request)
  }

  /** Opens a song or video and passes it on; null when the service doesn't have it. */
  private async openPlayable(link: LinkRow, url: string, headers: Record<string, string>, request: MediaRequest): Promise<Response | null> {
    if (request.signal.aborted) throw new LinkError('The app stopped waiting.')
    // Both apply only until it starts: the rest is read as it plays, and dropped by the reader when the app leaves.
    const start = new AbortController()
    const giveUp = () => start.abort()
    const timer = setTimeout(giveUp, MEDIA_TIMEOUT_MS)
    request.signal.addEventListener('abort', giveUp)
    try {
      const answer = await this.openMedia(link, url, { ...headers, ...mediaRequestHeaders(request) }, start.signal, request.method)
      return await relayMedia(answer)
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', giveUp)
    }
  }

  /** A cover of a linked service, for a path it handed out under /v1/artwork, passed on the same way. */
  async openCover(linkPublicId: string, pathAndQuery: string, signal: AbortSignal): Promise<Response | null> {
    if (!/^\/v1\/artwork[/?]/i.test(pathAndQuery) || pathAndQuery.includes('..')) return null
    const link = this.enabled('provider').find((l) => l.publicId === linkPublicId)
    if (!link) return null
    const url = withToken(`${link.url}${pathAndQuery}`, this.token(link))
    const untilDone = AbortSignal.any([AbortSignal.timeout(MEDIA_TIMEOUT_MS), signal])
    return relayCover(await this.openMedia(link, url, { accept: 'image/*' }, untilDone))
  }

  /**
   * Opens a file of a linked service. A service at home may use private addresses only
   * on its own host: it can be asked about any address by anyone with a key, and must not get
   * this server to open one elsewhere on the home network for them.
   */
  private async openMedia(link: LinkRow, url: string, headers: Record<string, string>, signal: AbortSignal, method = 'GET'): Promise<Response> {
    const { resolve, fetch: doFetch } = this.deps
    const request = {
      method: method === 'HEAD' ? ('HEAD' as const) : ('GET' as const),
      headers,
      resolve,
      onHomeNetwork: await this.isOnHomeNetwork(link),
      homeHost: new URL(link.url).hostname,
      signal,
    }
    return openAnswer(url, request, doFetch)
  }

  /**
   * Artwork in a linked provider's results. The Player sends any address
   * containing /v1/artwork to the server it is set up with, so a linked
   * provider's own artwork paths are rewritten to come through ours
   * (openCover). Other addresses pass through unchanged.
   */
  artworkFor(link: LinkRow, artworkUrl: string | undefined, origin: string): string | undefined {
    if (!artworkUrl) return undefined
    const at = artworkUrl.toLowerCase().indexOf('/v1/artwork')
    if (at < 0) return /^https?:\/\//i.test(artworkUrl) ? artworkUrl : undefined
    let rest: string
    try {
      const u = new URL(artworkUrl, link.url)
      rest = u.pathname + u.search
    } catch {
      return undefined
    }
    if (!rest.toLowerCase().startsWith('/v1/artwork')) return undefined
    const p = new URL(rest, 'http://x')
    p.searchParams.delete('access_token')
    return `${origin}/v1/artwork/x-${link.publicId}?p=${encodeURIComponent(p.pathname + p.search)}`
  }
}

function parseManifest(link: LinkRow): AddonManifest | null {
  if (!link.manifest) return null
  try {
    return AddonManifest.parse(JSON.parse(link.manifest))
  } catch {
    return null
  }
}

function withToken(url: string, token: string | null): string {
  if (!token) return url
  const u = new URL(url)
  u.searchParams.set('access_token', token)
  return u.toString()
}
