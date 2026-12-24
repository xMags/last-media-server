import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { visibleLibraryIds } from '../auth/access.js'
import { resolveKey } from '../auth/keys.js'
import { getSetting } from '../config/settings.js'
import { type AppDeps, forwardedTrusted } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { libraryArea } from '../media/libraryFile.js'
import { serveFile } from '../media/range.js'
import {
  type AlbumRow,
  type TrackRow,
  albumById,
  albumByName,
  albumCover,
  albumsOfArtist,
  artistById,
  artistByName,
  lyricsOf,
  randomTracks,
  searchTracks,
  trackById,
  tracksOfAlbum,
  tracksOfArtist,
} from '../music/catalog.js'
import { releaseType } from '../music/releaseType.js'
import { audioFormat } from '../music/audioFormat.js'
import { LinkError } from '../links/http.js'
import type { ProviderTrack } from '../links/service.js'
import type { linkedServices } from '../db/schema.js'
import { publicOrigin, serverId } from './common.js'

/**
 * Last Music Player's Provider API (docs/PROVIDER_API.md in that project).
 *
 * The Player drops any track whose `sourceUrl` or `streamUrl` is not https
 * (or http to the same machine), and a home server is usually plain http on a
 * LAN address. So tracks carry no `streamUrl`, and their `sourceUrl` is a
 * stable https identifier under the reserved `.invalid` name, which never
 * resolves and never needs to. The Player streams through this server's own
 * `/v1/stream` route, which it builds from the server address it was given.
 * Identifiers also survive a change of the server's address.
 */

const ID = '[0-9A-Za-z]{16}'
type Kind = 'track' | 'album' | 'artist'

export function sourceUrl(sid: string, kind: Kind, publicId: string): string {
  return `https://lms.invalid/${sid}/${kind}/${publicId}`
}

export function parseSourceUrl(sid: string, url: string | undefined): { kind: Kind; id: string } | null {
  if (!url) return null
  const m = new RegExp(`^https://lms\\.invalid/([0-9a-f]{12})/(track|album|artist)/(${ID})$`).exec(url.trim())
  if (!m || m[1] !== sid) return null
  return { kind: m[2] as Kind, id: m[3]! }
}

const UrlBody = z.object({ url: z.string().min(1).max(2048) })

export function providerRoutes(deps: AppDeps) {
  const { db } = deps
  const sid = serverId(deps.secret)
  const app = new Hono()

  /** JSON routes send `Authorization: Bearer`; media routes can only carry `?access_token=`. */
  const auth = (c: Context) => {
    const header = c.req.header('authorization')
    const bearer = header?.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : undefined
    const found = resolveKey(db, bearer ?? c.req.query('access_token') ?? '', 'lmp', deps.now())
    if (!found) throw new ApiError(401, 'unauthorized', 'This key is not valid on this server.')
    return visibleLibraryIds(db, found.user)
  }

  const notFound = () => new ApiError(404, 'not_found', "That isn't on this server.")

  /** Where a song's files may really be: in its own library's folders. */
  const areaOf = (song: Pick<TrackRow, 'libraryId'>) => libraryArea(db, deps.env.mediaRoot, song.libraryId)

  /** A linked service's song or cover; trouble over there is answered as such. */
  const linkedMedia = async (opening: Promise<Response | null>): Promise<Response> => {
    const media = await opening.catch((err: unknown) => {
      const reason = err instanceof LinkError ? err.message : 'The service could not be read.'
      deps.log.debug('Linked music failed', { error: reason })
      throw new ApiError(502, 'linked_service_failed', reason)
    })
    if (!media) throw notFound()
    return media
  }

  const artwork = (origin: string, albumId: string, hasCover: number) => (hasCover ? `${origin}/v1/artwork/${albumId}` : undefined)

  const trackJson = (origin: string, t: TrackRow) => ({
    // The Player drops a search result without an `id`, though its spec doesn't list one.
    id: t.id,
    title: t.title,
    artist: t.artistName,
    album: t.albumName,
    sourceUrl: sourceUrl(sid, 'track', t.id),
    durationMs: t.durationMs ?? undefined,
    artworkUrl: artwork(origin, t.albumId, t.albumHasCover),
    provider: 'library',
    catalogId: t.id,
    albumCatalogId: t.albumId,
    artistCatalogId: t.artistId,
  })

  const releaseJson = (origin: string, a: AlbumRow) => ({
    catalogId: a.id,
    name: a.name,
    artistName: a.artistName,
    provider: 'library',
    sourceUrl: sourceUrl(sid, 'album', a.id),
    artworkUrl: artwork(origin, a.id, a.hasCover),
    // Only the year is known from tags, so no full release date is claimed.
    releaseType: releaseType(a),
    trackCount: a.trackCount,
  })

  /**
   * A linked provider's track as we hand it on. Its catalogue ids belong to
   * that service, so they are dropped (the Player would ask us about them);
   * its own artwork paths are rewritten to come through this server.
   */
  const linkedJson = (origin: string, link: typeof linkedServices.$inferSelect, t: ProviderTrack) => ({
    title: t.title,
    artist: t.artist,
    album: t.album,
    sourceUrl: t.sourceUrl,
    durationMs: t.durationMs,
    artworkUrl: deps.links.artworkFor(link, t.artworkUrl, origin),
    provider: t.provider,
  })

  /** Our results first, then each linked provider's, without repeats or links that claim to be ours. */
  const merge = (own: Array<{ sourceUrl: string }>, linked: Array<ReturnType<typeof linkedJson>>) => {
    const seen = new Set(own.map((t) => t.sourceUrl))
    const out: Array<object> = [...own]
    for (const t of linked) {
      if (seen.has(t.sourceUrl) || t.sourceUrl.startsWith('https://lms.invalid/' + sid + '/')) continue
      seen.add(t.sourceUrl)
      out.push(t)
    }
    return out
  }

  const isForeign = (url: string | undefined): url is string => !!url && /^https?:\/\//i.test(url) && !parseSourceUrl(sid, url)

  app.get('/providers', (c) => {
    auth(c)
    const capabilities = ['artist-detail-v1', 'album-detail-v1']
    return c.json({ capabilities, providers: [{ id: 'library', name: getSetting(db, 'serverName'), capabilities }] })
  })

  app.get('/search', async (c) => {
    const libIds = auth(c)
    const q = (c.req.query('q') ?? '').trim().slice(0, 500)
    if (!q) return c.json({ results: [] })
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const own = searchTracks(db, libIds, q, 50).map((t) => trackJson(origin, t))
    const linked = (await deps.links.providerSearch(q)).flatMap(({ link, tracks }) => tracks.map((t) => linkedJson(origin, link, t)))
    return c.json({ results: merge(own, linked) })
  })

  app.get('/related', async (c) => {
    const libIds = auth(c)
    const src = c.req.query('sourceUrl')
    if (isForeign(src)) {
      const r = await deps.links.providerRelated(src)
      const origin = publicOrigin(c, forwardedTrusted(c, deps))
      return c.json({ results: r ? merge([], r.tracks.map((t) => linkedJson(origin, r.link, t))) : [] })
    }
    const ref = parseSourceUrl(sid, src)
    const seed = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!seed) return c.json({ results: [] })
    const sameArtist = tracksOfArtist(db, libIds, seed.artistId, 200).filter((t) => t.id !== seed.id)
    const picks = shuffle(sameArtist).slice(0, 10)
    const sameGenre = seed.genre ? randomTracks(db, libIds, 40, { genre: seed.genre, excludeId: seed.id }) : []
    const more = randomTracks(db, libIds, 40, { excludeId: seed.id })
    const seen = new Set(picks.map((t) => t.id))
    for (const t of [...sameGenre, ...more]) {
      if (picks.length >= 25) break
      if (!seen.has(t.id)) {
        seen.add(t.id)
        picks.push(t)
      }
    }
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    return c.json({ results: shuffle(picks).map((t) => trackJson(origin, t)) })
  })

  /**
   * `result.streamUrl` is what the Player reads when it starts playback;
   * `results` is what it reads when a link is pasted. Both are sent.
   */
  app.post('/resolve', async (c) => {
    const libIds = auth(c)
    const { url } = await readJson(c, UrlBody)
    const ref = parseSourceUrl(sid, url)
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    if (!ref && isForeign(url)) {
      const r = await deps.links.providerResolve(url)
      if (!r) throw notFound()
      const json = linkedJson(origin, r.link, r.track ?? { sourceUrl: url })
      // The Player streams through us; the stream route reads the song from the linked service.
      return c.json({ result: { ...json, streamUrl: `${origin}/v1/stream/linked?url=${encodeURIComponent(url)}` }, results: [json] })
    }
    const list = ref?.kind === 'track' ? [trackById(db, libIds, ref.id)].filter((t) => t !== undefined) : ref?.kind === 'album' ? tracksOfAlbum(db, libIds, ref.id).slice(0, 1) : []
    const first = list[0]
    if (!first) throw notFound()
    const json = trackJson(origin, first)
    return c.json({ result: { ...json, audio: audioFormat(first), streamUrl: `${origin}/v1/stream/t-${first.id}` }, results: [json] })
  })

  app.post('/import-album', async (c) => {
    const libIds = auth(c)
    const { url } = await readJson(c, UrlBody)
    const ref = parseSourceUrl(sid, url)
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    if (!ref && isForeign(url)) {
      const r = await deps.links.providerImport(url)
      if (!r) throw notFound()
      return c.json({ results: merge([], r.tracks.map((t) => linkedJson(origin, r.link, t))) })
    }
    let list: TrackRow[] = []
    if (ref?.kind === 'album') list = tracksOfAlbum(db, libIds, ref.id)
    else if (ref?.kind === 'artist') list = tracksOfArtist(db, libIds, ref.id, 500)
    else if (ref?.kind === 'track') list = [trackById(db, libIds, ref.id)].filter((t) => t !== undefined)
    if (!list.length) throw notFound()
    return c.json({ results: list.map((t) => trackJson(origin, t)) })
  })

  app.get('/lyrics', async (c) => {
    const libIds = auth(c)
    const src = c.req.query('sourceUrl')
    if (isForeign(src) && deps.links.owner(src)) {
      const query = new URL(c.req.url).searchParams
      query.delete('access_token')
      const raw = (await deps.links.providerLyrics(src, query.toString())) as { found?: unknown } | null
      if (raw && typeof raw === 'object' && typeof raw.found === 'boolean') return c.json(lyricsShape(raw))
    }
    const ref = parseSourceUrl(sid, src)
    let track = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!track) {
      const title = (c.req.query('title') ?? '').trim().toLowerCase()
      const artist = (c.req.query('artist') ?? '').trim().toLowerCase()
      if (title) track = searchTracks(db, libIds, `${title}`, 50).find((t) => t.title.toLowerCase() === title && (!artist || t.artistName.toLowerCase() === artist))
    }
    const lyrics = track ? await lyricsOf(track, areaOf(track)) : null
    if (!track || !lyrics || (!lyrics.plain && !lyrics.synced.length)) return c.json({ found: false })
    return c.json({
      found: true,
      instrumental: false,
      source: 'library',
      trackName: track.title,
      artistName: track.artistName,
      plain: lyrics.plain,
      ...(lyrics.synced.length ? { synced: lyrics.synced } : {}),
    })
  })

  /** The stream id is opaque to the Player; ours is `t-<track id>`, and `?url=` (the sourceUrl) also works. */
  app.on(['GET', 'HEAD'], '/stream/:streamId', async (c) => {
    const libIds = auth(c)
    // Already decoded by the router; decoding again would break on a literal % and throw.
    const streamId = c.req.param('streamId')
    const fromId = new RegExp(`^t-(${ID})$`).exec(streamId)?.[1]
    const ref = parseSourceUrl(sid, c.req.query('url'))
    const id = fromId ?? (ref?.kind === 'track' ? ref.id : undefined)
    const track = id ? trackById(db, libIds, id) : undefined
    if (track) return serveFile(track.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(track) })
    const url = c.req.query('url')
    if (fromId || !isForeign(url)) throw notFound()
    return linkedMedia(deps.links.openSong(url, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), signal: c.req.raw.signal }))
  })

  app.on(['GET', 'HEAD'], '/artwork/:albumId', async (c) => {
    const libIds = auth(c)
    const linkId = /^x-([0-9A-Za-z]{16})$/.exec(c.req.param('albumId'))?.[1]
    if (linkId) return linkedMedia(deps.links.openCover(linkId, c.req.query('p') ?? '', c.req.raw.signal))
    const res = await albumCover(db, libIds, c.req.param('albumId'), c.req.method, deps.env.mediaRoot)
    if (!res) throw notFound()
    return res
  })

  /** Exactly one identity: catalogId, then sourceUrl, then name. An explicit id that misses is a 404. */
  const identity = (c: Context, kind: 'album' | 'artist') => {
    const catalogId = c.req.query('catalogId')
    const src = c.req.query('sourceUrl')
    const name = c.req.query('name')?.trim()
    if (catalogId) return { id: new RegExp(`^${ID}$`).test(catalogId) ? catalogId : '' }
    if (src) {
      const ref = parseSourceUrl(sid, src)
      return { id: ref?.kind === kind ? ref.id : '' }
    }
    if (name) return { name }
    throw new ApiError(400, 'invalid_request', 'Send one of catalogId, sourceUrl or name.')
  }

  app.get('/artists/detail', (c) => {
    const libIds = auth(c)
    const who = identity(c, 'artist')
    const artist = 'id' in who ? (who.id ? artistById(db, libIds, who.id) : undefined) : artistByName(db, libIds, who.name)
    if (!artist) throw notFound()
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const releases = albumsOfArtist(db, libIds, artist.id)
    const top = tracksOfArtist(db, libIds, artist.id, 10)
    const cover = releases.find((r) => r.hasCover)
    const genreNames = [...new Set(releases.map((r) => r.genre).filter((g): g is string => !!g))].slice(0, 32)
    return c.json({
      artist: {
        catalogId: artist.id,
        name: artist.name,
        provider: 'library',
        sourceUrl: sourceUrl(sid, 'artist', artist.id),
        artworkUrl: cover ? artwork(origin, cover.id, 1) : undefined,
        genreNames,
      },
      topSongs: top.map((t) => trackJson(origin, t)),
      releases: releases.slice(0, 24).map((r) => releaseJson(origin, r)),
      relatedArtists: [],
      stale: false,
      fetchedAt: deps.now().toISOString(),
    })
  })

  app.get('/albums/detail', (c) => {
    const libIds = auth(c)
    const which = identity(c, 'album')
    const album = 'id' in which ? (which.id ? albumById(db, libIds, which.id) : undefined) : albumByName(db, libIds, which.name)
    if (!album) throw notFound()
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    return c.json({
      release: releaseJson(origin, album),
      tracks: tracksOfAlbum(db, libIds, album.id).map((t) => trackJson(origin, t)),
      stale: false,
      fetchedAt: deps.now().toISOString(),
    })
  })

  // Discord's image proxy needs a public address; a home server has none to offer.
  app.post('/discord/artwork-url', (c) => {
    auth(c)
    return c.json({})
  })

  return app
}

/** Passes on only the lyrics fields the Player reads, with sane sizes. */
function lyricsShape(raw: Record<string, unknown>) {
  if (raw.found !== true) return { found: false }
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined)
  const synced = Array.isArray(raw.synced)
    ? raw.synced
        .slice(0, 5000)
        .filter((l): l is { timeMs: number; text: string } => !!l && typeof (l as { timeMs?: unknown }).timeMs === 'number' && typeof (l as { text?: unknown }).text === 'string')
        .map((l) => ({ timeMs: l.timeMs, text: l.text.slice(0, 1000) }))
    : undefined
  return {
    found: true,
    instrumental: raw.instrumental === true,
    source: str(raw.source, 64),
    trackName: str(raw.trackName, 1024),
    artistName: str(raw.artistName, 1024),
    plain: str(raw.plain, 200_000),
    ...(synced?.length ? { synced } : {}),
  }
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}
