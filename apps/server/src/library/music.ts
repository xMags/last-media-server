import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { and, eq, inArray, isNull, notExists, sql } from 'drizzle-orm'
import type { IAudioMetadata } from 'music-metadata'
import { newPublicId } from '../auth/tokens.js'
import type { Db } from '../db/client.js'
import { albums, artists, mediaFiles, tracks, type libraries } from '../db/schema.js'
import type { Logger } from '../log.js'
import { markCopies } from '../music/copies.js'
import { readAlacFormat } from './alac.js'
import type { KindScanner } from './scanner.js'

type LibraryRow = typeof libraries.$inferSelect
/** The database or an open transaction: both read and write the same way. */
type Writer = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

export const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.aiff', '.aif', '.wma', '.alac', '.ape', '.wv'])
const COVER_NAMES = new Set(['cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall'])
/** Disc folders inside an album folder: CD1, Disc 2, disk_3, DVD 1. */
const DISC_DIR = /^(cd|dis[ck]|dvd)[\s._-]*\d{1,2}\b/i
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp'])
export const UNKNOWN_ARTIST = 'Unknown artist'
export const VARIOUS_ARTISTS = 'Various Artists'

/** Lower case, accents kept apart from letters, single spaces: "Beyoncé" and "beyonce " meet. */
export function nameKey(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Names with a comma of their own, by nameKey. */
const COMMA_NAMES = ['earth, wind & fire', 'crosby, stills', 'emerson, lake & palmer', 'blood, sweat & tears', 'peter, paul']

/** What introduces the guests in a credit, as a word of its own. */
const GUESTS = /\b(?:feat|ft|featuring)\b\.?\s/i

/**
 * The main artist of a credit: "A.R. Rahman, Shreya Ghoshal & Kumar Vishwas" and
 * "A.R. Rahman feat. X" → "A.R. Rahman". "&" alone does not split, as it is as
 * often one act ("Simon & Garfunkel"), and neither does "Tyler, The Creator".
 */
export function mainArtist(credit: string): string {
  const semi = withoutGuests(credit).split(';')[0]!
  const key = nameKey(semi)
  const first = COMMA_NAMES.some((n) => key.startsWith(n)) ? semi : semi.split(/,\s+(?!the\s)/i)[0]!
  return first.trim() || credit
}

/**
 * "A (feat. B)" → "A". The space and bracket before the guests are trimmed rather than
 * matched: a pattern with optional spaces on both sides of the bracket is very slow on a
 * long run of them.
 */
function withoutGuests(credit: string): string {
  const at = credit.search(GUESTS)
  if (at < 0) return credit
  return credit.slice(0, at).trimEnd().replace(/[([]$/, '').trimEnd()
}

/** "01 - Song.flac", "1-02. Song.mp3" → "Song", for files with no title tag. */
export function titleFromFile(file: string): string {
  const base = path.parse(file).name
  return base.replace(/^\s*(\d{1,2}[-.])?\d{1,3}\s*[-._)]?\s+/, '').trim() || base
}

export interface TrackTags {
  title: string
  artist: string
  /** Everyone credited, when that is more than `artist`. */
  artistCredit: string | null
  albumArtist: string
  /** An album is tagged but its album artist is not: `albumArtist` is only the song's own artist. */
  albumArtistGuessed: boolean
  album: string
  trackNo: number | null
  discNo: number | null
  year: number | null
  genre: string | null
  durationMs: number | null
  codec: string | null
  bitrate: number | null
  sampleRate: number | null
  bitDepth: number | null
  hasPicture: boolean
  lyrics: string | null
}

const clean = (s: string | undefined | null) => {
  const t = s?.replace(/\0/g, '').trim()
  return t ? t.slice(0, 500) : null
}
const positive = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null)

/** Turns what the tag reader found into the fields we keep, filling gaps from the file and folder names. */
export function tagsFrom(meta: Pick<IAudioMetadata, 'common' | 'format'> | null, file: string): TrackTags {
  const c = meta?.common
  const f = meta?.format
  const several = c?.artists && c.artists.length > 1 ? clean(c.artists.join(', ')) : null
  const credit = several ?? clean(c?.artist) ?? clean(c?.artists?.[0]) ?? UNKNOWN_ARTIST
  const artist = mainArtist((several && clean(c?.artists?.[0])) || credit)
  const taggedAlbumArtist = clean(c?.albumArtist)
  const albumArtist = (taggedAlbumArtist && mainArtist(taggedAlbumArtist)) ?? (c?.compilation ? VARIOUS_ARTISTS : artist)
  const year = positive(c?.year)
  return {
    title: clean(c?.title) ?? titleFromFile(file),
    artist,
    artistCredit: credit === artist ? null : credit,
    albumArtist,
    albumArtistGuessed: !!clean(c?.album) && !clean(c?.albumArtist) && !c?.compilation,
    album: clean(c?.album) ?? path.basename(path.dirname(file)),
    trackNo: positive(c?.trackNumber),
    discNo: positive(c?.discNumber),
    year: year && year >= 1000 && year <= 9999 ? year : null,
    genre: clean(c?.genres?.[0]),
    durationMs: f?.duration ? Math.round(f.duration * 1000) : null,
    codec: clean(f?.codec),
    bitrate: positive(f?.bitrate),
    sampleRate: positive(f?.sampleRate),
    bitDepth: positive(f?.bitsPerSample),
    hasPicture: (c?.picture?.length ?? 0) > 0,
    lyrics: lyricsFromTags(c?.lyrics as unknown),
  }
}

/** Embedded lyrics arrive as strings or as objects with timed parts, depending on the format and reader version. */
function lyricsFromTags(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim()) return entry.slice(0, 100_000)
    if (entry && typeof entry === 'object') {
      const e = entry as { text?: unknown; syncText?: Array<{ text?: unknown; timestamp?: unknown }> }
      if (Array.isArray(e.syncText) && e.syncText.length) {
        const lines = e.syncText
          .filter((l) => typeof l.timestamp === 'number')
          .map((l) => `[${lrcStamp(l.timestamp as number)}]${typeof l.text === 'string' ? l.text : ''}`)
        if (lines.length) return lines.join('\n').slice(0, 100_000)
      }
      if (typeof e.text === 'string' && e.text.trim()) return e.text.slice(0, 100_000)
    }
  }
  return null
}

function lrcStamp(ms: number): string {
  const m = Math.floor(ms / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

export type TagReader = (file: string) => Promise<Pick<IAudioMetadata, 'common' | 'format'> | null>

export const readTags: TagReader = async (file) => {
  const { parseFile } = await import('music-metadata')
  try {
    const { common, format } = await parseFile(file, { duration: true, skipCovers: false })
    const alac = format.codec === 'ALAC' ? await readAlacFormat(file) : null
    return { common, format: alac ? { ...format, bitsPerSample: alac.bitDepth, sampleRate: alac.sampleRate } : format }
  } catch {
    return null
  }
}

interface DirState {
  cover: string | null
  lrc: Map<string, string>
  /** File base name → track row id, for every audio file seen in this folder. */
  tracks: Map<string, number>
}

/**
 * The music part of a scan. Audio files get a media_files row (so the shared
 * scanner removes them when they go) and a tracks row; covers and .lrc files
 * are attached once the walk is done.
 */
export class MusicScanner implements KindScanner {
  private dirs = new Map<number, Map<string, DirState>>()

  constructor(
    private readonly db: Db,
    private readonly log: Logger,
    private readonly now: () => Date,
    private readonly read: TagReader = readTags,
  ) {}

  /** A new scan starts clean: what a stopped or failed one gathered is dropped. */
  start(lib: LibraryRow): void {
    this.dirs.delete(lib.id)
  }

  private dir(libraryId: number, dir: string): DirState {
    let lib = this.dirs.get(libraryId)
    if (!lib) this.dirs.set(libraryId, (lib = new Map()))
    let d = lib.get(dir)
    if (!d) lib.set(dir, (d = { cover: null, lrc: new Map(), tracks: new Map() }))
    return d
  }

  async onFile(lib: LibraryRow, file: string, gen: number): Promise<void> {
    const ext = path.extname(file).toLowerCase()
    const parsed = path.parse(file)
    if (IMAGE_EXTENSIONS.has(ext) && COVER_NAMES.has(parsed.name.toLowerCase())) {
      const d = this.dir(lib.id, parsed.dir)
      // cover.* wins over folder.* and the rest.
      if (!d.cover || parsed.name.toLowerCase() === 'cover') d.cover = file
      return
    }
    if (ext === '.lrc') {
      this.dir(lib.id, parsed.dir).lrc.set(parsed.name, file)
      return
    }
    if (!AUDIO_EXTENSIONS.has(ext)) return
    const trackId = await this.scanAudio(lib, file, gen)
    if (trackId !== null) this.dir(lib.id, parsed.dir).tracks.set(parsed.name, trackId)
  }

  private async scanAudio(lib: LibraryRow, file: string, gen: number): Promise<number | null> {
    const { db } = this
    const st = await fs.stat(file).catch(() => null)
    if (!st) return null
    const existing = db.select().from(mediaFiles).where(eq(mediaFiles.path, file)).get()
    if (existing && existing.libraryId === lib.id && existing.size === st.size && existing.mtimeMs === Math.floor(st.mtimeMs)) {
      const track = db.select({ id: tracks.id }).from(tracks).where(eq(tracks.mediaFileId, existing.id)).get()
      if (track) {
        db.update(mediaFiles).set({ seenAt: gen }).where(eq(mediaFiles.id, existing.id)).run()
        return track.id
      }
    }

    const tags = tagsFrom(await this.read(file), file)
    return db.transaction((tx) => {
      const artistId = this.artistId(tx, lib.id, tags.artist)
      const albumArtistId = tags.albumArtist === tags.artist ? artistId : this.artistId(tx, lib.id, tags.albumArtist)
      const albumId = this.albumId(tx, lib.id, albumArtistId, tags, '', existing?.addedAt)
      const fileValues = { libraryId: lib.id, size: st.size, mtimeMs: Math.floor(st.mtimeMs), status: 'matched' as const, problem: null, seenAt: gen }
      const fileId = existing
        ? (tx.update(mediaFiles).set({ ...fileValues, status: existing.status === 'ignored' ? 'ignored' : 'matched' }).where(eq(mediaFiles.id, existing.id)).run(), existing.id)
        : tx.insert(mediaFiles).values({ ...fileValues, publicId: newPublicId(), path: file, addedAt: this.now() }).returning({ id: mediaFiles.id }).get().id
      const { albumArtist: _a, album: _b, artist: _c, ...trackTags } = tags
      const values = { ...trackTags, libraryId: lib.id, albumId, artistId }
      return tx
        .insert(tracks)
        .values({ ...values, mediaFileId: fileId })
        .onConflictDoUpdate({ target: tracks.mediaFileId, set: values })
        .returning({ id: tracks.id })
        .get().id
    })
  }

  private artistId(tx: Writer, libraryId: number, name: string): number {
    const key = nameKey(name)
    const found = tx.select({ id: artists.id }).from(artists).where(and(eq(artists.libraryId, libraryId), eq(artists.nameKey, key))).get()
    if (found) return found.id
    return tx.insert(artists).values({ publicId: newPublicId(), libraryId, name, nameKey: key }).returning({ id: artists.id }).get().id
  }

  private albumId(
    tx: Writer,
    libraryId: number,
    artistId: number,
    tags: Pick<TrackTags, 'album' | 'year' | 'genre'>,
    groupKey = '',
    addedAt = this.now(),
  ): number {
    const key = nameKey(tags.album)
    const found = tx
      .select({ id: albums.id, year: albums.year, genre: albums.genre, addedAt: albums.addedAt })
      .from(albums)
      .where(and(eq(albums.libraryId, libraryId), eq(albums.artistId, artistId), eq(albums.nameKey, key), eq(albums.groupKey, groupKey)))
      .get()
    if (found) {
      if ((!found.year && tags.year) || (!found.genre && tags.genre)) {
        tx.update(albums).set({ year: found.year ?? tags.year, genre: found.genre ?? tags.genre }).where(eq(albums.id, found.id)).run()
      }
      // An album is as old as its first song, also when songs are filed again.
      if (addedAt < found.addedAt) tx.update(albums).set({ addedAt }).where(eq(albums.id, found.id)).run()
      return found.id
    }
    return tx
      .insert(albums)
      .values({ publicId: newPublicId(), libraryId, artistId, name: tags.album, nameKey: key, groupKey, year: tags.year, genre: tags.genre, addedAt })
      .returning({ id: albums.id })
      .get().id
  }

  /**
   * Puts songs of one album back together when their files name no album
   * artist: each was filed under its own singers. Songs count as one album when
   * they share a folder (disc folders count as their parent), album name and
   * year. The artist of more than half of them is the album's artist (the rest
   * have guests); with no such artist it is by Various Artists.
   */
  private joinAlbums(tx: Writer, libraryId: number): void {
    const songs = tx
      .select({
        id: tracks.id,
        artistId: tracks.artistId,
        year: tracks.year,
        genre: tracks.genre,
        path: mediaFiles.path,
        albumId: tracks.albumId,
        album: albums.name,
        nameKey: albums.nameKey,
        addedAt: albums.addedAt,
      })
      .from(tracks)
      .innerJoin(mediaFiles, eq(mediaFiles.id, tracks.mediaFileId))
      .innerJoin(albums, eq(albums.id, tracks.albumId))
      .where(and(eq(tracks.libraryId, libraryId), eq(tracks.albumArtistGuessed, true)))
      .orderBy(tracks.id)
      .all()

    const groups = new Map<string, { place: string; songs: typeof songs }>()
    for (const song of songs) {
      const dir = path.dirname(song.path)
      const place = `${DISC_DIR.test(path.basename(dir)) ? path.dirname(dir) : dir}\0${song.year ?? ''}`
      const key = `${place}\0${song.nameKey}`
      const group = groups.get(key)
      if (group) group.songs.push(song)
      else groups.set(key, { place, songs: [song] })
    }

    for (const { place, songs: members } of groups.values()) {
      const first = members[0]!
      const perArtist = new Map<number, number>()
      for (const m of members) perArtist.set(m.artistId, (perArtist.get(m.artistId) ?? 0) + 1)
      const main = [...perArtist].find(([, n]) => n * 2 > members.length)?.[0]
      const tags = { album: first.album, year: first.year, genre: members.find((m) => m.genre)?.genre ?? null }
      // Joining is not adding: the album keeps the date its first song came.
      const addedAt = new Date(Math.min(...members.map((m) => m.addedAt.getTime())))
      const albumId =
        main !== undefined
          ? this.albumId(tx, libraryId, main, tags, '', addedAt)
          : this.albumId(tx, libraryId, this.artistId(tx, libraryId, VARIOUS_ARTISTS), tags, createHash('sha256').update(place).digest('hex').slice(0, 16), addedAt)
      for (const m of members) {
        if (m.albumId !== albumId) tx.update(tracks).set({ albumId }).where(eq(tracks.id, m.id)).run()
      }
    }
  }

  async finish(lib: LibraryRow, _gen: number, okFolders: string[]): Promise<void> {
    const { db } = this
    const seen = this.dirs.get(lib.id) ?? new Map<string, DirState>()
    this.dirs.delete(lib.id)
    const under = (p: string) => okFolders.some((r) => p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep))

    db.transaction((tx) => {
      this.joinAlbums(tx, lib.id)
      markCopies(tx, lib.id)

      // Each album's cover, decided once per scan: a folder that has one wins over one that
      // doesn't, so disc folders without a cover can't clear it.
      const covers = new Map<number, string | null>()
      for (const [dir, d] of seen) {
        if (!under(dir) || d.tracks.size === 0) continue
        const ids = [...d.tracks.values()]
        // Sidecar lyrics: same base name as the audio file.
        for (const [base, trackId] of d.tracks) {
          tx.update(tracks).set({ lyricsPath: d.lrc.get(base) ?? null }).where(eq(tracks.id, trackId)).run()
        }
        // A cover file covers the albums of the tracks beside it; for disc folders
        // (Album/CD1, Album/CD2) one in the folder above counts too.
        const cover = d.cover ?? (DISC_DIR.test(path.basename(dir)) ? seen.get(path.dirname(dir))?.cover ?? null : null)
        for (const r of tx.select({ albumId: tracks.albumId }).from(tracks).where(inArray(tracks.id, ids)).all()) {
          if (!covers.get(r.albumId)) covers.set(r.albumId, cover)
        }
      }
      for (const [albumId, coverPath] of covers) tx.update(albums).set({ coverPath }).where(eq(albums.id, albumId)).run()

      // Embedded pictures stand in where no cover file was found.
      const needing = tx.select({ id: albums.id }).from(albums).where(and(eq(albums.libraryId, lib.id), isNull(albums.coverPath))).all()
      for (const a of needing) {
        const t = tx.select({ id: tracks.id }).from(tracks).where(and(eq(tracks.albumId, a.id), eq(tracks.hasPicture, true))).limit(1).get()
        tx.update(albums).set({ coverTrackId: t?.id ?? null }).where(eq(albums.id, a.id)).run()
      }

      // Albums and artists that lost their last track.
      tx.delete(albums)
        .where(and(eq(albums.libraryId, lib.id), notExists(tx.select({ x: sql`1` }).from(tracks).where(eq(tracks.albumId, albums.id)))))
        .run()
      tx.delete(artists)
        .where(
          and(
            eq(artists.libraryId, lib.id),
            notExists(tx.select({ x: sql`1` }).from(tracks).where(eq(tracks.artistId, artists.id))),
            notExists(tx.select({ x: sql`1` }).from(albums).where(eq(albums.artistId, artists.id))),
          ),
        )
        .run()
    })
    const counts = db
      .select({ n: sql<number>`count(*)` })
      .from(tracks)
      .where(eq(tracks.libraryId, lib.id))
      .get()
    this.log.info('Music indexed', { library: lib.name, tracks: counts?.n ?? 0 })
  }
}
