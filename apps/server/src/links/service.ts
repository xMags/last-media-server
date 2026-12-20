import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { openText } from '../auth/crypto.js'
import type { Db } from '../db/client.js'
import { linkedServices } from '../db/schema.js'
import type { Logger } from '../log.js'
import { type FetchLike, LinkError, TtlCache, fetchJson } from './http.js'

export const LINK_TOKEN_PURPOSE = 'link-token'

type LinkRow = typeof linkedServices.$inferSelect

// ---- What we accept from other services ----------------------------------

const Http = z.string().max(16_384).refine((u) => /^https?:\/\//i.test(u), 'http(s) only')
const Text = (max: number) => z.string().max(max)

export const AddonManifest = z.object({
  id: Text(256),
  name: Text(256),
  version: Text(64).optional(),
  types: z.array(Text(64)).max(50).default([]),
  idPrefixes: z.array(Text(64)).max(50).optional(),
  resources: z
    .array(z.union([Text(64), z.object({ name: Text(64), types: z.array(Text(64)).max(50).optional(), idPrefixes: z.array(Text(64)).max(50).optional() })]))
    .max(50),
})
export type AddonManifest = z.infer<typeof AddonManifest>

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

/** Whether an add-on's manifest says it answers `resource` for this type and id. */
export function addonServes(m: AddonManifest, resource: string, type: string, id: string): boolean {
  for (const r of m.resources) {
    const name = typeof r === 'string' ? r : r.name
    if (name !== resource) continue
    const types = typeof r === 'string' ? m.types : (r.types ?? m.types)
    const prefixes = typeof r === 'string' ? m.idPrefixes : (r.idPrefixes ?? m.idPrefixes)
    if (!types.includes(type)) continue
    if (prefixes && prefixes.length && !prefixes.some((p) => id.startsWith(p))) continue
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
  fetch?: FetchLike
}

export class LinkedServices {
  /** Which linked provider a foreign track link came from. */
  private owners = new TtlCache<number>(6 * 60 * 60 * 1000, 20_000)
  private streams = new TtlCache<unknown>(60 * 1000, 2000)

  constructor(private readonly deps: LinkDeps) {}

  private get fetch(): FetchLike {
    return this.deps.fetch ?? fetch
  }

  enabled(kind: 'addon' | 'provider'): LinkRow[] {
    return this.deps.db.select().from(linkedServices).where(and(eq(linkedServices.kind, kind), eq(linkedServices.enabled, true))).all()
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

  /** Runs one request against a service, recording the outcome; failures become null, never errors for the caller. */
  private async ask(link: LinkRow, url: string, req: Parameters<typeof fetchJson>[1] = {}): Promise<unknown | null> {
    try {
      const out = await fetchJson(url, req, this.fetch)
      this.note(link, null)
      return out
    } catch (err) {
      const message = err instanceof LinkError ? err.message : 'The service could not be read.'
      this.note(link, message)
      this.deps.log.debug('Linked service failed', { name: link.name, error: message })
      return null
    }
  }

  // -- Checking a service before it is saved --

  async probeAddon(input: string): Promise<{ base: string; manifest: AddonManifest }> {
    const base = addonBase(input)
    const raw = await fetchJson(`${base}/manifest.json`, { timeoutMs: 10_000 }, this.fetch)
    const parsed = AddonManifest.safeParse(raw)
    if (!parsed.success) throw new LinkError("That address doesn't serve an add-on manifest.")
    const serves = parsed.data.resources.some((r) => ['stream', 'subtitles'].includes(typeof r === 'string' ? r : r.name))
    if (!serves) throw new LinkError('That add-on offers no streams or subtitles to merge.')
    return { base, manifest: parsed.data }
  }

  async probeProvider(input: string, token: string | null): Promise<{ base: string; name: string }> {
    const base = input.trim().replace(/\/+$/, '')
    const raw = await fetchJson(`${base}/v1/providers`, { timeoutMs: 10_000, headers: token ? { authorization: `Bearer ${token}` } : {} }, this.fetch)
    const providers = (raw as { providers?: Array<{ name?: unknown }> } | null)?.providers
    const name = Array.isArray(providers) && typeof providers[0]?.name === 'string' ? providers[0].name : new URL(base).host
    return { base, name: String(name).slice(0, 64) }
  }

  // -- Video: merged into the Halo add-on --

  async addonStreams(type: string, id: string): Promise<Array<z.infer<typeof Stream> & { subtitles?: z.infer<typeof Subtitle>[] }>> {
    const out = await Promise.all(
      this.enabled('addon').map(async (link) => {
        const m = parseManifest(link)
        if (!m || !addonServes(m, 'stream', type, id)) return []
        const url = `${link.url}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`
        const cached = this.streams.get(url)
        const raw = cached ?? (await this.ask(link, url))
        if (raw && !cached) this.streams.set(url, raw)
        return each(Stream, (raw as { streams?: unknown } | null)?.streams, 50).map((s) => ({
          ...s,
          name: [link.name, s.name].filter(Boolean).join('\n'),
          subtitles: each(Subtitle, s.subtitles, 200),
        }))
      }),
    )
    return out.flat()
  }

  async addonSubtitles(type: string, id: string, extra: string | undefined): Promise<z.infer<typeof Subtitle>[]> {
    const out = await Promise.all(
      this.enabled('addon').map(async (link) => {
        const m = parseManifest(link)
        if (!m || !addonServes(m, 'subtitles', type, id)) return []
        const tail = extra ? `/${extra.replace(/\.json$/, '')}` : ''
        const raw = await this.ask(link, `${link.url}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}${tail}.json`)
        return each(Subtitle, (raw as { subtitles?: unknown } | null)?.subtitles, 200)
      }),
    )
    return out.flat()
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
   * Where a player should fetch a linked track from: the provider's own stream
   * address with its key added. The bytes go from that service to the player.
   */
  async streamLocation(sourceUrl: string): Promise<string | null> {
    const r = await this.providerResolve(sourceUrl)
    if (!r) return null
    const target = r.streamUrl ?? `${r.link.url}/v1/stream/remote?url=${encodeURIComponent(sourceUrl)}`
    return withToken(target, this.token(r.link))
  }

  /** An artwork address on a linked provider, for a path it handed out under /v1/artwork. */
  artworkLocation(linkPublicId: string, pathAndQuery: string): string | null {
    if (!/^\/v1\/artwork[/?]/i.test(pathAndQuery) || pathAndQuery.includes('..')) return null
    const link = this.enabled('provider').find((l) => l.publicId === linkPublicId)
    if (!link) return null
    return withToken(`${link.url}${pathAndQuery}`, this.token(link))
  }

  /**
   * Artwork in a linked provider's results. The Player sends any address
   * containing /v1/artwork to the server it is set up with, so a linked
   * provider's own artwork paths are rewritten to come through ours (as a
   * redirect, not a relay). Other addresses pass through unchanged.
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
