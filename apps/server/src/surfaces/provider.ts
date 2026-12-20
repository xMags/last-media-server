import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { visibleLibraryIds } from '../auth/access.js'
import { resolveKey } from '../auth/keys.js'
import { getSetting } from '../config/settings.js'
import type { AppDeps } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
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
    const found = resolveKey(db, bearer ?? c.req.query('access_token') ?? '', deps.now())
    if (!found) throw new ApiError(401, 'unauthorized', 'This key is not valid on this server.')
    return visibleLibraryIds(db, found.user)
  }

  const notFound = () => new ApiError(404, 'not_found', "That isn't on this server.")

  const artwork = (origin: string, albumId: string, hasCover: number) => (hasCover ? `${origin}/v1/artwork/${albumId}` : undefined)

  const trackJson = (origin: string, t: TrackRow) => ({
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
    releaseType: a.trackCount <= 3 ? 'single' : a.trackCount <= 6 ? 'ep' : 'album',
    trackCount: a.trackCount,
  })

  app.get('/providers', (c) => {
    auth(c)
    const capabilities = ['artist-detail-v1', 'album-detail-v1']
    return c.json({ capabilities, providers: [{ id: 'library', name: getSetting(db, 'serverName'), capabilities }] })
  })

  app.get('/search', (c) => {
    const libIds = auth(c)
    const q = (c.req.query('q') ?? '').trim()
    if (!q) return c.json({ results: [] })
    const origin = publicOrigin(c)
    return c.json({ results: searchTracks(db, libIds, q, 50).map((t) => trackJson(origin, t)) })
  })

  app.get('/related', (c) => {
    const libIds = auth(c)
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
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
    const origin = publicOrigin(c)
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
    const origin = publicOrigin(c)
    const list = ref?.kind === 'track' ? [trackById(db, libIds, ref.id)].filter((t) => t !== undefined) : ref?.kind === 'album' ? tracksOfAlbum(db, libIds, ref.id).slice(0, 1) : []
    const first = list[0]
    if (!first) throw notFound()
    const json = trackJson(origin, first)
    return c.json({ result: { ...json, streamUrl: `${origin}/v1/stream/t-${first.id}` }, results: [json] })
  })

  app.post('/import-album', async (c) => {
    const libIds = auth(c)
    const { url } = await readJson(c, UrlBody)
    const ref = parseSourceUrl(sid, url)
    const origin = publicOrigin(c)
    let list: TrackRow[] = []
    if (ref?.kind === 'album') list = tracksOfAlbum(db, libIds, ref.id)
    else if (ref?.kind === 'artist') list = tracksOfArtist(db, libIds, ref.id, 500)
    else if (ref?.kind === 'track') list = [trackById(db, libIds, ref.id)].filter((t) => t !== undefined)
    if (!list.length) throw notFound()
    return c.json({ results: list.map((t) => trackJson(origin, t)) })
  })

  app.get('/lyrics', async (c) => {
    const libIds = auth(c)
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    let track = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!track) {
      const title = (c.req.query('title') ?? '').trim().toLowerCase()
      const artist = (c.req.query('artist') ?? '').trim().toLowerCase()
      if (title) track = searchTracks(db, libIds, `${title}`, 50).find((t) => t.title.toLowerCase() === title && (!artist || t.artistName.toLowerCase() === artist))
    }
    const lyrics = track ? await lyricsOf(track) : null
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
  app.on(['GET', 'HEAD'], '/stream/:streamId', (c) => {
    const libIds = auth(c)
    const streamId = decodeURIComponent(c.req.param('streamId'))
    const fromId = new RegExp(`^t-(${ID})$`).exec(streamId)?.[1]
    const ref = parseSourceUrl(sid, c.req.query('url'))
    const id = fromId ?? (ref?.kind === 'track' ? ref.id : undefined)
    const track = id ? trackById(db, libIds, id) : undefined
    if (!track) throw notFound()
    return serveFile(track.path, { method: c.req.method, range: c.req.header('range') })
  })

  app.on(['GET', 'HEAD'], '/artwork/:albumId', async (c) => {
    const libIds = auth(c)
    const res = await albumCover(db, libIds, c.req.param('albumId'), c.req.method)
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
    const origin = publicOrigin(c)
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
    const origin = publicOrigin(c)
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

function shuffle<T>(items: T[]): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}
