import { createHash } from 'node:crypto'
import { type Context, Hono } from 'hono'
import { getSetting } from '../config/settings.js'
import type { AppDeps } from '../context.js'
import { ApiError } from '../http/errors.js'
import {
  type AlbumRow,
  type ArtistRow,
  albumById,
  albumByName,
  albumList,
  albumsOfArtist,
  artistById,
  artistByName,
  genres,
  listArtists,
  randomTracks,
  searchAlbums,
  searchArtists,
  searchTracks,
  trackById,
  tracksOfAlbum,
  tracksOfArtist,
} from '../music/catalog.js'
import { parseSourceUrl } from '../surfaces/provider.js'
import { serverId } from '../surfaces/common.js'
import { accountAuth, accountShapes } from './common.js'

/**
 * The catalogue part of Last Music Player's account API, built from the
 * person's own library. Listing "catalog" in GET /v1/server makes the Player
 * show its catalogue Home, album and artist pages and full search; this
 * answers them with the music on this server.
 *
 * Home is the discovery answer: rows the Player shows under their own
 * titles. Album and artist pages come in two forms the Player asks for:
 * by id (`/catalog/albums/<id>`, from Home rows) and by identity
 * (`/catalog/albums/detail?catalogId=`, from search and the library).
 *
 * The Player sends a region with most calls; this server has one library,
 * so the region is ignored.
 */

const ID = /^[0-9A-Za-z]{16}$/
const SHELF_SIZE = 20
const GENRE_ROWS = 3
const GENRE_MIN_SONGS = 4

/** The one region offered. It is the Player's own default, so its region choice stays as it is. */
const REGION = 'in'

export function catalogRoutes(deps: AppDeps) {
  const { db } = deps
  const sid = serverId(deps.secret)
  const shapes = accountShapes(sid)
  const app = new Hono()
  const auth = (c: Context) => accountAuth(deps, c)
  const notFound = () => new ApiError(404, 'not_found', "That isn't on this server.")

  /** An artist's picture: the cover of their newest album that has one. */
  const artistArt = (libIds: number[], artistId: string) => {
    const covered = albumsOfArtist(db, libIds, artistId).find((a) => a.hasCover)
    return covered ? shapes.cover(covered.id, 1) : undefined
  }

  /** The same order all day for one person, a different one tomorrow. */
  const dailyOrder = <T extends { id: string }>(items: T[], userId: number) => {
    const day = deps.now().toISOString().slice(0, 10)
    const rank = (id: string) => createHash('sha256').update(`${day}:${userId}:${id}`).digest('hex')
    return items.map((item) => ({ item, key: rank(item.id) })).sort((a, b) => (a.key < b.key ? -1 : 1)).map((x) => x.item)
  }

  /** Which album or artist a provider-style page means: an id, a link, or a name. */
  const albumFrom = (c: Context, libIds: number[]): AlbumRow | undefined => {
    const catalogId = c.req.query('catalogId')
    if (catalogId) return ID.test(catalogId) ? albumById(db, libIds, catalogId) : undefined
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    if (c.req.query('sourceUrl')) return ref?.kind === 'album' ? albumById(db, libIds, ref.id) : undefined
    const name = c.req.query('name')?.trim()
    if (!name) throw new ApiError(400, 'invalid_request', 'Send one of catalogId, sourceUrl or name.')
    return albumByName(db, libIds, name)
  }

  const artistFrom = (c: Context, libIds: number[]): ArtistRow | undefined => {
    const catalogId = c.req.query('catalogId')
    if (catalogId) return ID.test(catalogId) ? artistById(db, libIds, catalogId) : undefined
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    if (c.req.query('sourceUrl')) return ref?.kind === 'artist' ? artistById(db, libIds, ref.id) : undefined
    const name = c.req.query('name')?.trim()
    if (!name) throw new ApiError(400, 'invalid_request', 'Send one of catalogId, sourceUrl or name.')
    return artistByName(db, libIds, name)
  }

  app.get('/music/catalog/storefronts', (c) => {
    auth(c)
    return c.json({ storefronts: [{ code: REGION, name: getSetting(db, 'serverName') }] })
  })

  /** Home: recently added, picked for you, artists, then the biggest genres. */
  app.get('/music/catalog/discovery', (c) => {
    const { user, libIds } = auth(c)
    const shelves: Array<{ id: string; title: string; resourceType: string; items: object[] }> = []
    const add = (id: string, title: string, resourceType: string, items: object[]) => {
      if (items.length) shelves.push({ id, title, resourceType, items })
    }
    add('recently-added', 'Recently added', 'album', albumList(db, libIds, 'newest', SHELF_SIZE, 0).map(shapes.albumItem))
    const everyAlbum = albumList(db, libIds, 'newest', 5000, 0)
    add('picked-for-you', 'Picked for you', 'album', dailyOrder(everyAlbum, user.id).slice(0, SHELF_SIZE).map(shapes.albumItem))
    const artists = listArtists(db, libIds)
      .sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name))
      .slice(0, SHELF_SIZE)
    add('artists', 'Artists', 'artist', artists.map((a) => shapes.artistItem(a, artistArt(libIds, a.id))))
    const biggest = genres(db, libIds)
      .filter((g) => g.songCount >= GENRE_MIN_SONGS)
      .sort((a, b) => b.songCount - a.songCount)
      .slice(0, GENRE_ROWS)
    for (const g of biggest) {
      add(`genre-${createHash('sha256').update(g.name).digest('hex').slice(0, 12)}`, g.name, 'song', randomTracks(db, libIds, SHELF_SIZE, { genre: g.name }).map(shapes.songItem))
    }
    c.header('cache-control', 'no-store')
    return c.json({ shelves })
  })

  // ---- Pages by identity (search and the library open these) -----------------------
  // Registered before the pages by id, which would otherwise take "detail" as an id.

  app.get('/music/catalog/albums/detail', (c) => {
    const { libIds } = auth(c)
    const album = albumFrom(c, libIds)
    if (!album) throw notFound()
    return c.json({
      release: shapes.releaseJson(album),
      tracks: tracksOfAlbum(db, libIds, album.id).map(shapes.trackJson),
      stale: false,
      fetchedAt: deps.now().toISOString(),
    })
  })

  app.get('/music/catalog/artists/detail', (c) => {
    const { libIds } = auth(c)
    const artist = artistFrom(c, libIds)
    if (!artist) throw notFound()
    const releases = albumsOfArtist(db, libIds, artist.id)
    return c.json({
      artist: {
        ...shapes.providerArtistJson(artist, artistArt(libIds, artist.id)),
        genreNames: [...new Set(releases.map((r) => r.genre).filter((g): g is string => !!g))].slice(0, 32),
      },
      topSongs: tracksOfArtist(db, libIds, artist.id, 10).map(shapes.trackJson),
      releases: releases.map(shapes.releaseJson),
      relatedArtists: [],
      stale: false,
      fetchedAt: deps.now().toISOString(),
    })
  })

  /** "See all" on an artist page. */
  app.get('/music/catalog/artists/detail/view/:section', (c) => {
    const { libIds } = auth(c)
    const artist = artistFrom(c, libIds)
    if (!artist) throw notFound()
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '100', 10) || 100))
    const section = c.req.param('section')
    if (section === 'top-songs') return c.json({ resourceType: 'song', items: tracksOfArtist(db, libIds, artist.id, limit).map(shapes.trackJson) })
    if (section === 'similar-artists') return c.json({ resourceType: 'artist', items: [] })
    if (section !== 'full-albums' && section !== 'singles') throw notFound()
    const releases = albumsOfArtist(db, libIds, artist.id).filter((a) => (section === 'singles') === (shapes.releaseType(a) !== 'album'))
    return c.json({ resourceType: 'album', items: releases.slice(0, limit).map(shapes.releaseJson) })
  })

  /** An artist by name, for a song's artist link. */
  app.get('/music/catalog/artists/resolve', (c) => {
    const { libIds } = auth(c)
    const name = c.req.query('name')?.trim()
    const artist = name ? artistByName(db, libIds, name) : undefined
    if (!artist) throw notFound()
    return c.json({ artist: shapes.artistItem(artist, artistArt(libIds, artist.id)) })
  })

  /** A song's album, for "Go to album". */
  app.get('/music/catalog/songs/album', (c) => {
    const { libIds } = auth(c)
    const catalogId = c.req.query('catalogId')
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    const id = catalogId && ID.test(catalogId) ? catalogId : ref?.kind === 'track' ? ref.id : undefined
    let track = id ? trackById(db, libIds, id) : undefined
    if (!track) {
      const title = (c.req.query('title') ?? '').trim().toLowerCase()
      const artist = (c.req.query('artist') ?? '').trim().toLowerCase()
      if (title) track = searchTracks(db, libIds, title, 50).find((t) => t.title.toLowerCase() === title && (!artist || t.artistName.toLowerCase() === artist))
    }
    if (!track) throw notFound()
    return c.json({ album: { provider: 'library', catalogId: track.albumId, name: track.albumName, artistName: track.albumArtistName } })
  })

  // ---- Pages by id (Home rows open these) ---------------------------------------------

  app.get('/music/catalog/albums/:id', (c) => {
    const { libIds } = auth(c)
    const id = c.req.param('id')
    const album = ID.test(id) ? albumById(db, libIds, id) : undefined
    if (!album) throw notFound()
    return c.json({ album: shapes.albumItem(album), tracks: tracksOfAlbum(db, libIds, album.id).map(shapes.songItem) })
  })

  app.get('/music/catalog/artists/:id', (c) => {
    const { libIds } = auth(c)
    const id = c.req.param('id')
    const artist = ID.test(id) ? artistById(db, libIds, id) : undefined
    if (!artist) throw notFound()
    const releases = albumsOfArtist(db, libIds, artist.id)
    return c.json({
      artist: shapes.artistItem(artist, artistArt(libIds, artist.id)),
      topSongs: tracksOfArtist(db, libIds, artist.id, 10).map(shapes.songItem),
      albums: releases.filter((a) => shapes.releaseType(a) === 'album').map(shapes.albumItem),
      singles: releases.filter((a) => shapes.releaseType(a) !== 'album').map(shapes.albumItem),
      similarArtists: [],
    })
  })

  // ---- Search ------------------------------------------------------------------------

  app.get('/music/search/all', (c) => {
    const { libIds } = auth(c)
    const q = (c.req.query('q') ?? '').trim().slice(0, 500)
    if (!q) return c.json({ songs: [], artists: [], albums: [], playlists: [] })
    return c.json({
      songs: searchTracks(db, libIds, q, 25).map(shapes.trackJson),
      artists: searchArtists(db, libIds, q, 10).map((a) => shapes.providerArtistJson(a, artistArt(libIds, a.id))),
      albums: searchAlbums(db, libIds, q, 10).map(shapes.releaseJson),
      playlists: [],
    })
  })

  return app
}
