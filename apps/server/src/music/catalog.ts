import { type SQL, and, asc, count, desc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import type { Db } from '../db/client.js'
import { albums, artists, mediaFiles, tracks } from '../db/schema.js'
import { parseLrc, type Lyrics } from '../library/lyrics.js'
import { mainArtist } from '../library/music.js'
import { type LibraryArea, libraryArea, openLibraryFile, readLibraryText } from '../media/libraryFile.js'
import { serveFile } from '../media/range.js'
import { sniffImage } from '../metadata/artwork.js'
import { likePattern } from '../surfaces/common.js'

/**
 * Read-side queries over the music tables, shared by the Last Music Player
 * provider routes and the Subsonic API. Every query is limited to the
 * library ids the caller may see.
 */

const albumArtist = alias(artists, 'album_artist')

const trackColumns = {
  rowId: tracks.id,
  copyOf: tracks.copyOf,
  id: mediaFiles.publicId,
  path: mediaFiles.path,
  size: mediaFiles.size,
  addedAt: mediaFiles.addedAt,
  libraryId: tracks.libraryId,
  title: tracks.title,
  artistCredit: tracks.artistCredit,
  trackNo: tracks.trackNo,
  discNo: tracks.discNo,
  durationMs: tracks.durationMs,
  year: tracks.year,
  genre: tracks.genre,
  codec: tracks.codec,
  bitrate: tracks.bitrate,
  sampleRate: tracks.sampleRate,
  bitDepth: tracks.bitDepth,
  hasPicture: tracks.hasPicture,
  lyrics: tracks.lyrics,
  lyricsPath: tracks.lyricsPath,
  albumId: albums.publicId,
  albumName: albums.name,
  albumYear: albums.year,
  albumHasCover: sql<number>`(${albums.coverPath} is not null or ${albums.coverTrackId} is not null)`,
  artistId: artists.publicId,
  artistName: artists.name,
  albumArtistId: albumArtist.publicId,
  albumArtistName: albumArtist.name,
}

export type TrackRow = NonNullable<ReturnType<ReturnType<typeof trackQuery>['get']>>

const visible = (libIds: number[]) => (libIds.length ? inArray(tracks.libraryId, libIds) : sql`0`)
const playable = sql`${mediaFiles.status} != 'ignored'`
/** What lists show: playable songs, each once however many copies of its file there are. */
const listed = and(playable, isNull(tracks.copyOf))

function trackQuery(db: Db, where: SQL | undefined) {
  return db
    .select(trackColumns)
    .from(tracks)
    .innerJoin(mediaFiles, eq(mediaFiles.id, tracks.mediaFileId))
    .innerJoin(albums, eq(albums.id, tracks.albumId))
    .innerJoin(artists, eq(artists.id, tracks.artistId))
    .innerJoin(albumArtist, eq(albumArtist.id, albums.artistId))
    .where(where)
}

const DAY_MS = 24 * 60 * 60 * 1000

const albumOrder = [asc(tracks.discNo), asc(tracks.trackNo), asc(tracks.title)]

export function trackById(db: Db, libIds: number[], publicId: string): TrackRow | undefined {
  const find = (id: string) => trackQuery(db, and(visible(libIds), playable, eq(mediaFiles.publicId, id))).get() as TrackRow | undefined
  const track = find(publicId)
  // An app may still hold the id of a copy that lists no longer show.
  return track?.copyOf ? find(track.copyOf) ?? track : track
}

/** Every song the caller may see, by artist, album and track order. */
export function allTracks(db: Db, libIds: number[]): TrackRow[] {
  return trackQuery(db, and(visible(libIds), listed))
    .orderBy(asc(artists.name), asc(albums.name), ...albumOrder)
    .all() as TrackRow[]
}

export function searchTracks(db: Db, libIds: number[], q: string, limit: number, offset = 0): TrackRow[] {
  const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 8)
  // Every word must appear in the title, the artists (guests too) or the album.
  const conds = words.map((w) => {
    const p = likePattern(w.slice(0, 100))
    return or(sql`${tracks.title} LIKE ${p} ESCAPE '\\'`, sql`${artists.name} LIKE ${p} ESCAPE '\\'`, sql`${tracks.artistCredit} LIKE ${p} ESCAPE '\\'`, sql`${albums.name} LIKE ${p} ESCAPE '\\'`)
  })
  return trackQuery(db, and(visible(libIds), listed, ...conds))
    .orderBy(asc(artists.name), asc(albums.name), ...albumOrder)
    .limit(limit)
    .offset(offset)
    .all() as TrackRow[]
}

/** Songs whose main artist has one of these names, whatever the case and accents. */
export function tracksByArtistNames(db: Db, libIds: number[], names: string[]): TrackRow[] {
  if (!names.length) return []
  return trackQuery(db, and(visible(libIds), listed, inArray(artists.nameKey, names.map(normalisedKey))))
    .orderBy(asc(albums.name), ...albumOrder)
    .all() as TrackRow[]
}

/** The songs with these public ids that the caller may see, in the order of the ids. */
export function tracksByIds(db: Db, libIds: number[], publicIds: string[]): TrackRow[] {
  if (!publicIds.length) return []
  const found = trackQuery(db, and(visible(libIds), listed, inArray(mediaFiles.publicId, publicIds))).all() as TrackRow[]
  const byId = new Map(found.map((track) => [track.id, track]))
  return publicIds.map((id) => byId.get(id)).filter((track) => track !== undefined)
}

/**
 * The songs added last. Files found on the same day count as added together, so
 * that a new album is listed in its own order and not in the order it was read.
 */
export function newestTracks(db: Db, libIds: number[], limit: number): TrackRow[] {
  return trackQuery(db, and(visible(libIds), listed))
    .orderBy(desc(sql`cast(${mediaFiles.addedAt} / ${DAY_MS} as integer)`), desc(albums.addedAt), desc(albums.id), ...albumOrder)
    .limit(limit)
    .all() as TrackRow[]
}

export function tracksOfAlbum(db: Db, libIds: number[], albumPublicId: string): TrackRow[] {
  return trackQuery(db, and(visible(libIds), listed, eq(albums.publicId, albumPublicId))).orderBy(...albumOrder).all() as TrackRow[]
}

export function tracksOfArtist(db: Db, libIds: number[], artistPublicId: string, limit: number): TrackRow[] {
  return trackQuery(db, and(visible(libIds), listed, or(eq(artists.publicId, artistPublicId), eq(albumArtist.publicId, artistPublicId))))
    .orderBy(desc(albums.year), asc(albums.name), ...albumOrder)
    .limit(limit)
    .all() as TrackRow[]
}

export function randomTracks(db: Db, libIds: number[], limit: number, filter?: { genre?: string; fromYear?: number; toYear?: number; excludeId?: string }): TrackRow[] {
  const conds: Array<SQL | undefined> = [visible(libIds), listed]
  if (filter?.genre) conds.push(eq(tracks.genre, filter.genre))
  if (filter?.fromYear) conds.push(sql`${tracks.year} >= ${filter.fromYear}`)
  if (filter?.toYear) conds.push(sql`${tracks.year} <= ${filter.toYear}`)
  if (filter?.excludeId) conds.push(sql`${mediaFiles.publicId} != ${filter.excludeId}`)
  return trackQuery(db, and(...conds)).orderBy(sql`random()`).limit(limit).all() as TrackRow[]
}

export function tracksByGenre(db: Db, libIds: number[], genre: string, limit: number, offset: number): TrackRow[] {
  return trackQuery(db, and(visible(libIds), listed, eq(tracks.genre, genre)))
    .orderBy(asc(artists.name), asc(albums.name), ...albumOrder)
    .limit(limit)
    .offset(offset)
    .all() as TrackRow[]
}

export interface AlbumRow {
  rowId: number
  id: string
  name: string
  year: number | null
  genre: string | null
  addedAt: Date
  hasCover: number
  artistId: string
  artistName: string
  trackCount: number
  /** The one title all its songs share, if they do (nearly always: its only song). */
  onlyTitle: string | null
  durationMs: number
}

const albumColumns = {
  rowId: albums.id,
  id: albums.publicId,
  name: albums.name,
  year: albums.year,
  genre: albums.genre,
  addedAt: albums.addedAt,
  hasCover: sql<number>`(${albums.coverPath} is not null or ${albums.coverTrackId} is not null)`,
  artistId: artists.publicId,
  artistName: artists.name,
  trackCount: sql<number>`(select count(*) from ${tracks} where ${tracks.albumId} = ${albums.id} and ${tracks.copyOf} is null)`,
  onlyTitle: sql<string | null>`(select case when count(distinct ${tracks.title}) = 1 then min(${tracks.title}) end from ${tracks} where ${tracks.albumId} = ${albums.id} and ${tracks.copyOf} is null)`,
  durationMs: sql<number>`coalesce((select sum(${tracks.durationMs}) from ${tracks} where ${tracks.albumId} = ${albums.id} and ${tracks.copyOf} is null), 0)`,
}

const albumVisible = (libIds: number[]) => (libIds.length ? inArray(albums.libraryId, libIds) : sql`0`)

function albumQuery(db: Db, where: SQL | undefined) {
  return db.select(albumColumns).from(albums).innerJoin(artists, eq(artists.id, albums.artistId)).where(where)
}

export function albumById(db: Db, libIds: number[], publicId: string): AlbumRow | undefined {
  return albumQuery(db, and(albumVisible(libIds), eq(albums.publicId, publicId))).get()
}

export function albumByName(db: Db, libIds: number[], name: string): AlbumRow | undefined {
  return albumQuery(db, and(albumVisible(libIds), sql`${albums.nameKey} = ${normalisedKey(name)}`)).orderBy(desc(albums.year)).get()
}

/**
 * An artist's own albums, and the albums joined under Various Artists that
 * they sing on: those files never said whose album it is, so it counts as each
 * singer's. listArtists and albumCount follow the same rule.
 */
export function albumsOfArtist(db: Db, libIds: number[], artistPublicId: string): AlbumRow[] {
  const singsOn = sql`(${albums.groupKey} != '' and ${albums.id} in (
    select t.album_id from tracks t join artists a on a.id = t.artist_id where a.public_id = ${artistPublicId}))`
  return albumQuery(db, and(albumVisible(libIds), or(eq(artists.publicId, artistPublicId), singsOn))).orderBy(desc(albums.year), asc(albums.name)).all()
}

export type AlbumListType = 'newest' | 'random' | 'alphabeticalByName' | 'alphabeticalByArtist' | 'byYear' | 'byGenre' | 'recent' | 'frequent' | 'highest' | 'starred'

export function albumList(db: Db, libIds: number[], type: AlbumListType, size: number, offset: number, opts: { fromYear?: number; toYear?: number; genre?: string } = {}): AlbumRow[] {
  const conds: Array<SQL | undefined> = [albumVisible(libIds)]
  let order: SQL[] = [desc(albums.addedAt), desc(albums.id)]
  switch (type) {
    case 'random':
      order = [sql`random()`]
      break
    case 'alphabeticalByName':
      order = [asc(sql`${albums.name} collate nocase`)]
      break
    case 'alphabeticalByArtist':
      order = [asc(sql`${artists.name} collate nocase`), asc(albums.year)]
      break
    case 'byYear': {
      const from = opts.fromYear ?? 0
      const to = opts.toYear ?? 9999
      conds.push(sql`${albums.year} between ${Math.min(from, to)} and ${Math.max(from, to)}`)
      order = [from <= to ? asc(albums.year) : desc(albums.year)]
      break
    }
    case 'byGenre':
      conds.push(eq(albums.genre, opts.genre ?? ''))
      break
    // No play counts or ratings are kept, so these fall back to the newest.
    default:
      break
  }
  return albumQuery(db, and(...conds)).orderBy(...order).limit(size).offset(offset).all()
}

export function searchAlbums(db: Db, libIds: number[], q: string, limit: number, offset = 0): AlbumRow[] {
  return albumQuery(db, and(albumVisible(libIds), sql`${albums.name} LIKE ${likePattern(q.slice(0, 100))} ESCAPE '\\'`))
    .orderBy(asc(albums.name))
    .limit(limit)
    .offset(offset)
    .all()
}

export interface ArtistRow {
  rowId: number
  id: string
  name: string
  albumCount: number
}

const artistVisible = (libIds: number[]) => (libIds.length ? inArray(artists.libraryId, libIds) : sql`0`)
const artistColumns = {
  rowId: artists.id,
  id: artists.publicId,
  name: artists.name,
  // Table names are written out: Drizzle drops them from columns in a one-table select.
  albumCount: sql<number>`(
    (select count(*) from albums b where b.artist_id = artists.id) +
    (select count(distinct t.album_id) from tracks t join albums b on b.id = t.album_id
      where t.artist_id = artists.id and b.group_key != '' and b.artist_id != artists.id))`,
}

export function artistById(db: Db, libIds: number[], publicId: string): ArtistRow | undefined {
  return db.select(artistColumns).from(artists).where(and(artistVisible(libIds), eq(artists.publicId, publicId))).get()
}

/** By name, or by the main artist of a full credit ("A, B & C"). */
export function artistByName(db: Db, libIds: number[], name: string): ArtistRow | undefined {
  const find = (n: string) => db.select(artistColumns).from(artists).where(and(artistVisible(libIds), eq(artists.nameKey, normalisedKey(n)))).get()
  return find(name) ?? find(mainArtist(name))
}

/** Artists that have at least one album (see albumsOfArtist), as music apps list them. */
export function listArtists(db: Db, libIds: number[]): ArtistRow[] {
  return db
    .select(artistColumns)
    .from(artists)
    .where(and(artistVisible(libIds), sql`(
      exists (select 1 from albums b where b.artist_id = artists.id)
      or exists (select 1 from tracks t join albums b on b.id = t.album_id where t.artist_id = artists.id and b.group_key != ''))`))
    .orderBy(asc(sql`${artists.name} collate nocase`))
    .all()
}

export function searchArtists(db: Db, libIds: number[], q: string, limit: number, offset = 0): ArtistRow[] {
  return db
    .select(artistColumns)
    .from(artists)
    .where(and(artistVisible(libIds), like(artists.name, likePattern(q.slice(0, 100)))))
    .orderBy(asc(artists.name))
    .limit(limit)
    .offset(offset)
    .all()
}

export function genres(db: Db, libIds: number[]): Array<{ name: string; songCount: number; albumCount: number }> {
  return db
    .select({ name: tracks.genre, songCount: count(), albumCount: sql<number>`count(distinct ${tracks.albumId})` })
    .from(tracks)
    .where(and(visible(libIds), sql`${tracks.genre} is not null`, isNull(tracks.copyOf)))
    .groupBy(tracks.genre)
    .orderBy(asc(tracks.genre))
    .all() as Array<{ name: string; songCount: number; albumCount: number }>
}

function normalisedKey(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Far more than any song's lyrics; a larger .lrc is read this far. */
const LYRICS_MAX_BYTES = 200_000

/** Sidecar .lrc first (usually timed), then lyrics in the file's tags. */
export async function lyricsOf(track: Pick<TrackRow, 'lyrics' | 'lyricsPath'>, area: LibraryArea): Promise<Lyrics | null> {
  if (track.lyricsPath) {
    const text = await readLibraryText(track.lyricsPath, area, LYRICS_MAX_BYTES)
    if (text?.trim()) return parseLrc(text)
  }
  if (track.lyrics?.trim()) return parseLrc(track.lyrics)
  return null
}

/** Embedded pictures, kept briefly so a page of covers doesn't reopen every file. */
const pictureCache = new Map<string, { data: Uint8Array; type: string }>()
const PICTURE_CACHE_MAX = 64
/** Larger embedded pictures are not served: no real cover needs more, and each is held in memory. */
const PICTURE_MAX_BYTES = 10 * 1024 * 1024

/** The cover of an album: its cover file, else the picture inside one of its tracks. */
export async function albumCover(db: Db, libIds: number[], albumPublicId: string, method: string, mediaRoot: string): Promise<Response | null> {
  if (!libIds.length) return null
  const row = db
    .select({ coverPath: albums.coverPath, coverTrackId: albums.coverTrackId, libraryId: albums.libraryId })
    .from(albums)
    .where(and(inArray(albums.libraryId, libIds), eq(albums.publicId, albumPublicId)))
    .get()
  if (!row) return null
  const area = libraryArea(db, mediaRoot, row.libraryId)
  const headers = { 'cache-control': 'private, max-age=86400' }
  if (row.coverPath) return serveFile(row.coverPath, { method, range: undefined, within: area }, headers)
  if (!row.coverTrackId) return null
  const file = db
    .select({ path: mediaFiles.path, mtimeMs: mediaFiles.mtimeMs })
    .from(tracks)
    .innerJoin(mediaFiles, eq(mediaFiles.id, tracks.mediaFileId))
    .where(eq(tracks.id, row.coverTrackId))
    .get()
  if (!file) return null
  const cacheKey = `${file.path}:${file.mtimeMs}`
  let pic = pictureCache.get(cacheKey)
  if (!pic) {
    const opened = await openLibraryFile(file.path, area)
    if (!opened) return null
    await opened.handle.close()
    const { parseFile } = await import('music-metadata')
    const meta = await parseFile(opened.realPath, { skipCovers: false, duration: false }).catch(() => null)
    const p = meta?.common.picture?.[0]
    if (!p || p.data.byteLength > PICTURE_MAX_BYTES) return null
    // The type comes from the picture's bytes, never from the tag: a tag can claim anything,
    // text/html included, which would turn a cover address into a page on this server's origin.
    const type = sniffImage(p.data.subarray(0, 12))
    if (!type) return null
    pic = { data: p.data, type }
    pictureCache.set(cacheKey, pic)
    if (pictureCache.size > PICTURE_CACHE_MAX) pictureCache.delete(pictureCache.keys().next().value!)
  }
  return new Response(method === 'HEAD' ? null : new Uint8Array(pic.data), {
    headers: { ...headers, 'content-type': pic.type, 'content-length': String(pic.data.byteLength) },
  })
}
