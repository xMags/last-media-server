import { createHash } from 'node:crypto'
import path from 'node:path'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { visibleLibraryIds } from '../auth/access.js'
import { SUBSONIC_KEY_PURPOSE, openText } from '../auth/crypto.js'
import { resolveKey } from '../auth/keys.js'
import { safeEqual } from '../auth/tokens.js'
import type { AppDeps } from '../context.js'
import { accessKeys, libraries, users } from '../db/schema.js'
import { libraryArea } from '../media/libraryFile.js'
import { contentTypeFor, serveFile } from '../media/range.js'
import {
  type AlbumListType,
  type AlbumRow,
  type ArtistRow,
  type TrackRow,
  albumById,
  albumCover,
  albumList,
  albumsOfArtist,
  artistById,
  genres,
  listArtists,
  lyricsOf,
  randomTracks,
  searchAlbums,
  searchArtists,
  searchTracks,
  trackById,
  tracksByGenre,
  tracksOfAlbum,
  tracksOfArtist,
} from '../music/catalog.js'
import { VERSION } from '../version.js'

/**
 * The Subsonic API with the OpenSubsonic additions, at /rest. Users sign in
 * with their name and a Subsonic key as the password (plain, `enc:` hex, or
 * md5 token + salt), or with the key alone through `apiKey`.
 * Files are served as they are: no transcoding.
 */

const API_VERSION = '1.16.1'
const IGNORED_ARTICLES = 'The El La Los Las Le Les'

type Json = string | number | boolean | null | undefined | Json[] | { [k: string]: Json }
type Obj = { [k: string]: Json }

class SubsonicError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

const ERR = {
  missing: (p: string) => new SubsonicError(10, `Required parameter is missing: ${p}`),
  auth: () => new SubsonicError(40, 'Wrong username or password.'),
  conflict: () => new SubsonicError(43, 'Send either a username and password, or an API key, not both.'),
  apiKey: () => new SubsonicError(44, 'Invalid API key.'),
  denied: () => new SubsonicError(50, 'This user may not do that.'),
  notFound: (what = 'That item') => new SubsonicError(70, `${what} was not found.`),
  unsupported: (what: string) => new SubsonicError(0, `${what} isn't supported by this server.`),
}

// ---- Serialisation -------------------------------------------------------

const xmlEscape = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')

/** Objects become elements: plain values are attributes, objects and arrays are children, `value` is text. */
export function toXml(name: string, value: Json): string {
  if (Array.isArray(value)) return value.map((v) => toXml(name, v)).join('')
  if (value === null || value === undefined) return ''
  if (typeof value !== 'object') return `<${name}>${xmlEscape(String(value))}</${name}>`
  let attrs = ''
  let children = ''
  let text = ''
  for (const [k, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue
    if (k === 'value' && typeof v !== 'object') text = xmlEscape(String(v))
    else if (typeof v === 'object') children += toXml(k, v)
    else attrs += ` ${k}="${xmlEscape(String(v))}"`
  }
  return children || text ? `<${name}${attrs}>${text}${children}</${name}>` : `<${name}${attrs}/>`
}

function stripUndefined(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value && typeof value === 'object') {
    const out: Obj = {}
    for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) out[k] = stripUndefined(v)
    return out
  }
  return value
}

function respond(c: Context, format: string, body: Obj, failed?: SubsonicError) {
  const head = { status: failed ? 'failed' : 'ok', version: API_VERSION, type: 'lastmediaserver', serverVersion: VERSION, openSubsonic: true }
  const payload: Obj = failed ? { ...head, error: { code: failed.code, message: failed.message } } : { ...head, ...body }
  if (format === 'json' || format === 'jsonp') {
    const json = JSON.stringify({ 'subsonic-response': stripUndefined(payload) })
    const callback = c.req.query('callback')
    if (format === 'jsonp' && callback && /^[A-Za-z_$][\w$.]{0,63}$/.test(callback)) {
      return c.body(`${callback}(${json});`, 200, { 'content-type': 'application/javascript; charset=utf-8' })
    }
    return c.body(json, 200, { 'content-type': 'application/json; charset=utf-8' })
  }
  const xml = toXml('subsonic-response', payload).replace('<subsonic-response', '<subsonic-response xmlns="http://subsonic.org/restapi"')
  return c.body(`<?xml version="1.0" encoding="UTF-8"?>${xml}`, 200, { 'content-type': 'text/xml; charset=utf-8' })
}

// ---- Shapes ---------------------------------------------------------------

const seconds = (ms: number | null) => (ms ? Math.round(ms / 1000) : 0)

function song(t: TrackRow): Obj {
  const suffix = path.extname(t.path).slice(1).toLowerCase()
  return {
    id: t.id,
    parent: t.albumId,
    isDir: false,
    title: t.title,
    album: t.albumName,
    artist: t.artistName,
    track: t.trackNo ?? undefined,
    year: t.year ?? t.albumYear ?? undefined,
    genre: t.genre ?? undefined,
    coverArt: t.albumHasCover ? t.albumId : undefined,
    size: t.size,
    contentType: contentTypeFor(t.path),
    suffix,
    duration: seconds(t.durationMs),
    bitRate: t.bitrate ? Math.round(t.bitrate / 1000) : undefined,
    // A display path; the real location on disk stays private.
    path: `${t.albumArtistName}/${t.albumName}/${path.basename(t.path)}`,
    discNumber: t.discNo ?? undefined,
    created: t.addedAt.toISOString(),
    albumId: t.albumId,
    artistId: t.artistId,
    type: 'music',
    isVideo: false,
    mediaType: 'song',
    samplingRate: t.sampleRate ?? undefined,
    bitDepth: t.bitDepth ?? undefined,
    displayArtist: t.artistName,
    displayAlbumArtist: t.albumArtistName,
  }
}

/** Serves both the ID3 form (name) and the folder form (title, isDir) so either kind of client reads it. */
function album(a: AlbumRow): Obj {
  return {
    id: a.id,
    parent: a.artistId,
    isDir: true,
    name: a.name,
    title: a.name,
    album: a.name,
    artist: a.artistName,
    artistId: a.artistId,
    coverArt: a.hasCover ? a.id : undefined,
    songCount: a.trackCount,
    duration: seconds(a.durationMs),
    created: a.addedAt.toISOString(),
    year: a.year ?? undefined,
    genre: a.genre ?? undefined,
    mediaType: 'album',
  }
}

const artist = (a: ArtistRow): Obj => ({ id: a.id, name: a.name, albumCount: a.albumCount, coverArt: a.id })

/** Groups artists under first letters, ignoring leading articles. */
function indexOf(list: ArtistRow[]): Obj[] {
  const articles = IGNORED_ARTICLES.split(' ').map((a) => `${a.toLowerCase()} `)
  const groups = new Map<string, Obj[]>()
  for (const a of list) {
    let sortName = a.name.toLowerCase()
    for (const art of articles) if (sortName.startsWith(art)) sortName = sortName.slice(art.length)
    const first = sortName.normalize('NFKD').charAt(0).toUpperCase()
    const key = /[A-Z]/.test(first) ? first : '#'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(artist(a))
  }
  return [...groups.entries()].sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b))).map(([name, artist]) => ({ name, artist }))
}

/** A stable number per library for clients that expect numeric folder ids; never the row id. */
export function folderNumber(publicId: string): number {
  return Number.parseInt(createHash('sha256').update(publicId).digest('hex').slice(0, 7), 16)
}

// ---- Routes ---------------------------------------------------------------

export function subsonicRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono()

  /** Query and (for the formPost extension) form fields, query first. */
  const readParams = async (c: Context): Promise<URLSearchParams> => {
    const params = new URL(c.req.url).searchParams
    if (c.req.method === 'POST' && (c.req.header('content-type') ?? '').includes('application/x-www-form-urlencoded')) {
      const text = await c.req.text()
      if (text.length <= 64 * 1024) for (const [k, v] of new URLSearchParams(text)) if (!params.has(k)) params.append(k, v)
    }
    return params
  }

  type UserRow = typeof users.$inferSelect

  const authenticate = (p: URLSearchParams): UserRow => {
    const apiKey = p.get('apiKey')
    const name = p.get('u')
    if (apiKey) {
      if (name) throw ERR.conflict()
      const found = resolveKey(db, apiKey, 'subsonic', deps.now())
      if (!found) throw ERR.apiKey()
      return found.user
    }
    if (!name) throw ERR.missing('u')
    const user = db.select().from(users).where(sql`lower(${users.name}) = lower(${name})`).get()
    const keys = user
      ? db.select({ id: accessKeys.id, secretEnc: accessKeys.secretEnc }).from(accessKeys).where(and(eq(accessKeys.userId, user.id), isNotNull(accessKeys.secretEnc))).all()
      : []
    const plains = keys.map((k) => openText(deps.secret, SUBSONIC_KEY_PURPOSE, k.secretEnc!)).filter((k): k is string => k !== null)
    const token = p.get('t')
    const salt = p.get('s')
    let password = p.get('p')
    let matched: string | undefined
    if (token && salt) {
      const t = token.toLowerCase()
      matched = plains.find((k) => safeEqual(createHash('md5').update(k + salt).digest('hex'), t))
    } else if (password) {
      if (password.startsWith('enc:')) password = Buffer.from(password.slice(4), 'hex').toString('utf8')
      matched = plains.find((k) => safeEqual(k, password!))
    } else {
      throw ERR.missing('p')
    }
    if (!matched || !user) throw ERR.auth()
    // Resolving the matched key marks it and its user active, as the other surfaces do.
    resolveKey(db, matched, 'subsonic', deps.now())
    return user
  }

  /** Where a song's files may really be: in its own library's folders. */
  const areaOf = (song: Pick<TrackRow, 'libraryId'>) => libraryArea(db, deps.env.mediaRoot, song.libraryId)

  /** Visible music libraries, optionally narrowed to one folder. */
  const musicLibs = (user: UserRow, folder?: string | null) => {
    const ids = visibleLibraryIds(db, user)
    const libs = ids.length
      ? db.select({ id: libraries.id, publicId: libraries.publicId, name: libraries.name }).from(libraries).where(and(inArray(libraries.id, ids), eq(libraries.kind, 'music'))).all()
      : []
    if (!folder) return { libs, ids: libs.map((l) => l.id) }
    const picked = libs.filter((l) => String(folderNumber(l.publicId)) === folder)
    return { libs: picked, ids: picked.map((l) => l.id) }
  }

  const int = (p: URLSearchParams, key: string, fallback: number, max: number) => {
    const n = Number.parseInt(p.get(key) ?? '', 10)
    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback
  }
  const need = (p: URLSearchParams, key: string) => {
    const v = p.get(key)
    if (!v) throw ERR.missing(key)
    return v
  }

  type Handler = (ctx: { c: Context; p: URLSearchParams; user: UserRow }) => Obj | Response | Promise<Obj | Response>

  const handlers: Record<string, Handler> = {
    ping: () => ({}),
    getLicense: () => ({ license: { valid: true } }),
    getOpenSubsonicExtensions: () => ({
      openSubsonicExtensions: [
        { name: 'apiKeyAuthentication', versions: [1] },
        { name: 'formPost', versions: [1] },
        { name: 'songLyrics', versions: [1] },
      ],
    }),
    getMusicFolders: ({ user }) => ({ musicFolders: { musicFolder: musicLibs(user).libs.map((l) => ({ id: folderNumber(l.publicId), name: l.name })) } }),
    getIndexes: ({ p, user }) => ({ indexes: { lastModified: Date.now(), ignoredArticles: IGNORED_ARTICLES, index: indexOf(listArtists(db, musicLibs(user, p.get('musicFolderId')).ids)) } }),
    getArtists: ({ p, user }) => ({ artists: { ignoredArticles: IGNORED_ARTICLES, index: indexOf(listArtists(db, musicLibs(user, p.get('musicFolderId')).ids)) } }),
    getArtist: ({ p, user }) => {
      const { ids } = musicLibs(user)
      const a = artistById(db, ids, need(p, 'id'))
      if (!a) throw ERR.notFound('Artist')
      return { artist: { ...artist(a), album: albumsOfArtist(db, ids, a.id).map(album) } }
    },
    getAlbum: ({ p, user }) => {
      const { ids } = musicLibs(user)
      const a = albumById(db, ids, need(p, 'id'))
      if (!a) throw ERR.notFound('Album')
      return { album: { ...album(a), song: tracksOfAlbum(db, ids, a.id).map(song) } }
    },
    getSong: ({ p, user }) => {
      const t = trackById(db, musicLibs(user).ids, need(p, 'id'))
      if (!t) throw ERR.notFound('Song')
      return { song: song(t) }
    },
    /** Folder browsing maps onto artists → albums → songs. */
    getMusicDirectory: ({ p, user }) => {
      const { ids } = musicLibs(user)
      const id = need(p, 'id')
      const a = artistById(db, ids, id)
      if (a) return { directory: { id: a.id, name: a.name, child: albumsOfArtist(db, ids, a.id).map(album) } }
      const al = albumById(db, ids, id)
      if (al) return { directory: { id: al.id, name: al.name, parent: al.artistId, child: tracksOfAlbum(db, ids, al.id).map(song) } }
      throw ERR.notFound('Folder')
    },
    getAlbumList: ({ p, user }) => ({ albumList: { album: listAlbums(p, user) } }),
    getAlbumList2: ({ p, user }) => ({ albumList2: { album: listAlbums(p, user) } }),
    getRandomSongs: ({ p, user }) => {
      const { ids } = musicLibs(user, p.get('musicFolderId'))
      const fromYear = int(p, 'fromYear', 0, 9999) || undefined
      const toYear = int(p, 'toYear', 0, 9999) || undefined
      return { randomSongs: { song: randomTracks(db, ids, int(p, 'size', 10, 500), { genre: p.get('genre') ?? undefined, fromYear, toYear }).map(song) } }
    },
    getSongsByGenre: ({ p, user }) => {
      const { ids } = musicLibs(user, p.get('musicFolderId'))
      return { songsByGenre: { song: tracksByGenre(db, ids, need(p, 'genre'), int(p, 'count', 10, 500), int(p, 'offset', 0, 1_000_000)).map(song) } }
    },
    getGenres: ({ user }) => ({ genres: { genre: genres(db, musicLibs(user).ids).map((g) => ({ value: g.name, songCount: g.songCount, albumCount: g.albumCount })) } }),
    search2: ({ p, user }) => ({ searchResult2: search(p, user) }),
    search3: ({ p, user }) => ({ searchResult3: search(p, user) }),
    getTopSongs: ({ p, user }) => {
      const { ids } = musicLibs(user)
      const name = need(p, 'artist').toLowerCase()
      const a = listArtists(db, ids).find((x) => x.name.toLowerCase() === name)
      return { topSongs: { song: a ? tracksOfArtist(db, ids, a.id, int(p, 'count', 50, 500)).map(song) : [] } }
    },
    getSimilarSongs: ({ p, user }) => ({ similarSongs: { song: similar(p, user) } }),
    getSimilarSongs2: ({ p, user }) => ({ similarSongs2: { song: similar(p, user) } }),
    getArtistInfo: () => ({ artistInfo: {} }),
    getArtistInfo2: () => ({ artistInfo2: {} }),
    getAlbumInfo: () => ({ albumInfo: {} }),
    getAlbumInfo2: () => ({ albumInfo: {} }),
    getLyrics: async ({ p, user }) => {
      const { ids } = musicLibs(user)
      const title = (p.get('title') ?? '').toLowerCase()
      const artistName = (p.get('artist') ?? '').toLowerCase()
      const t = title ? searchTracks(db, ids, title, 50).find((x) => x.title.toLowerCase() === title && (!artistName || x.artistName.toLowerCase() === artistName)) : undefined
      const l = t ? await lyricsOf(t, areaOf(t)) : null
      return { lyrics: t && l ? { artist: t.artistName, title: t.title, value: l.plain } : {} }
    },
    getLyricsBySongId: async ({ p, user }) => {
      const t = trackById(db, musicLibs(user).ids, need(p, 'id'))
      if (!t) throw ERR.notFound('Song')
      const l = await lyricsOf(t, areaOf(t))
      if (!l) return { lyricsList: { structuredLyrics: [] } }
      const synced = l.synced.length > 0
      const line = synced ? l.synced.map((s) => ({ start: s.timeMs, value: s.text })) : l.plain.split('\n').map((value) => ({ value }))
      return { lyricsList: { structuredLyrics: [{ displayArtist: t.artistName, displayTitle: t.title, lang: 'und', synced, offset: 0, line }] } }
    },
    stream: ({ c, p, user }) => {
      const t = trackById(db, musicLibs(user).ids, need(p, 'id'))
      if (!t) throw ERR.notFound('Song')
      return serveFile(t.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(t) })
    },
    download: ({ c, p, user }) => {
      const t = trackById(db, musicLibs(user).ids, need(p, 'id'))
      if (!t) throw ERR.notFound('Song')
      const name = path.basename(t.path).replace(/[^\w.\- ()[\]]+/g, '_')
      return serveFile(t.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(t) }, { 'content-disposition': `attachment; filename="${name}"` })
    },
    /** Cover ids are album ids; song and artist ids fall back to an album of theirs. */
    getCoverArt: async ({ c, p, user }) => {
      const { ids } = musicLibs(user)
      const id = need(p, 'id')
      const albumId = albumById(db, ids, id)?.id ?? trackById(db, ids, id)?.albumId ?? albumsOfArtist(db, ids, id).find((a) => a.hasCover)?.id
      const res = albumId ? await albumCover(db, ids, albumId, c.req.method, deps.env.mediaRoot) : null
      if (!res) throw ERR.notFound('Cover art')
      return res
    },
    getUser: ({ p, user }) => {
      const asked = p.get('username') ?? user.name
      if (asked.toLowerCase() !== user.name.toLowerCase() && user.role !== 'owner') throw ERR.denied()
      const target = asked.toLowerCase() === user.name.toLowerCase() ? user : db.select().from(users).where(sql`lower(${users.name}) = lower(${asked})`).get()
      if (!target) throw ERR.notFound('User')
      return { user: userJson(target) }
    },
    getScanStatus: () => ({ scanStatus: { scanning: deps.scanner.progress().running !== null, count: 0 } }),
    startScan: ({ user }) => {
      if (user.role !== 'owner') throw ERR.denied()
      for (const l of musicLibs(user).libs) deps.scanner.enqueue(l.id)
      return { scanStatus: { scanning: true, count: 0 } }
    },
    // Play history and favourites are not kept; these answer empty so apps carry on.
    scrobble: () => ({}),
    getNowPlaying: () => ({ nowPlaying: {} }),
    getStarred: () => ({ starred: {} }),
    getStarred2: () => ({ starred2: {} }),
    getPlaylists: () => ({ playlists: {} }),
    getPlaylist: () => {
      throw ERR.notFound('Playlist')
    },
    getInternetRadioStations: () => ({ internetRadioStations: {} }),
    getPodcasts: () => ({ podcasts: {} }),
    getBookmarks: () => ({ bookmarks: {} }),
    getShares: () => ({ shares: {} }),
    star: () => {
      throw ERR.unsupported('Favourites')
    },
    unstar: () => {
      throw ERR.unsupported('Favourites')
    },
    createPlaylist: () => {
      throw ERR.unsupported('Playlists')
    },
  }

  const userJson = (u: UserRow): Obj => ({
    username: u.name,
    scrobblingEnabled: false,
    adminRole: u.role === 'owner',
    settingsRole: false,
    downloadRole: true,
    uploadRole: false,
    playlistRole: false,
    coverArtRole: true,
    commentRole: false,
    podcastRole: false,
    streamRole: true,
    jukeboxRole: false,
    shareRole: false,
    videoConversionRole: false,
    folder: musicLibs(u).libs.map((l) => folderNumber(l.publicId)),
  })

  const listAlbums = (p: URLSearchParams, user: UserRow) => {
    const type = need(p, 'type') as AlbumListType
    const { ids } = musicLibs(user, p.get('musicFolderId'))
    const opts = { fromYear: int(p, 'fromYear', 0, 9999), toYear: int(p, 'toYear', 9999, 9999), genre: p.get('genre') ?? undefined }
    return albumList(db, ids, type, int(p, 'size', 10, 500), int(p, 'offset', 0, 1_000_000), opts).map(album)
  }

  /** An empty query lists everything, page by page; apps use it to sync a whole library. */
  const search = (p: URLSearchParams, user: UserRow) => {
    const { ids } = musicLibs(user, p.get('musicFolderId'))
    const q = (p.get('query') ?? '').replace(/^"|"$/g, '').replace(/\*/g, ' ').trim()
    return {
      artist: searchArtists(db, ids, q, int(p, 'artistCount', 20, 500), int(p, 'artistOffset', 0, 1_000_000)).map(artist),
      album: searchAlbums(db, ids, q, int(p, 'albumCount', 20, 500), int(p, 'albumOffset', 0, 1_000_000)).map(album),
      song: searchTracks(db, ids, q, int(p, 'songCount', 20, 500), int(p, 'songOffset', 0, 1_000_000)).map(song),
    }
  }

  const similar = (p: URLSearchParams, user: UserRow) => {
    const { ids } = musicLibs(user)
    const id = need(p, 'id')
    const seed = trackById(db, ids, id)
    const genre = seed?.genre ?? albumById(db, ids, id)?.genre ?? undefined
    return randomTracks(db, ids, int(p, 'count', 50, 500), { genre, excludeId: seed?.id }).map(song)
  }

  app.all('/:method', async (c) => {
    if (c.req.method !== 'GET' && c.req.method !== 'POST' && c.req.method !== 'HEAD') return c.body(null, 405)
    const method = c.req.param('method').replace(/\.view$/, '')
    let p: URLSearchParams
    try {
      p = await readParams(c)
    } catch {
      p = new URLSearchParams()
    }
    const format = p.get('f') ?? 'xml'
    try {
      const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
      const user = authenticate(p)
      if (!handler) throw new SubsonicError(0, `Unknown method: ${method}`)
      const out = await handler({ c, p, user })
      if (out instanceof Response) {
        // Media errors (a vanished file) still answer in the API's own shape.
        if (out.status === 404 && out.headers.get('content-type')?.includes('application/json')) throw ERR.notFound('File')
        return out
      }
      return respond(c, format, out)
    } catch (err) {
      if (err instanceof SubsonicError) return respond(c, format, {}, err)
      deps.log.error('Subsonic request failed', { method, error: (err as Error).stack ?? String(err) })
      return respond(c, format, {}, new SubsonicError(0, 'Something went wrong on the server.'))
    }
  })

  return app
}
