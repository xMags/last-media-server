import { asc, desc, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { lmpPlaylistTracks, lmpPlaylists, lmpPlays } from '../db/schema.js'
import { type TrackRow, newestTracks, tracksByIds } from '../music/catalog.js'
import { playsInPlayer } from './addonMatch.js'

/** The rows this server adds to Last Music Player's Home as a playback addon. */

export interface AddonHomeRow {
  /** Stays the same from one answer to the next. */
  id: string
  title: string
  songs: TrackRow[]
}

/** The Player reads no more than this. */
const MAX_ROWS = 6
const MAX_SONGS = 50

/** More than a row shows, because songs the person can't see or the Player can't play drop out. */
const READ_LIMIT = 200

export function homeRows(db: Db, libIds: number[], userId: number): AddonHomeRow[] {
  const rows = [
    row('recently-added', 'Recently added', newestTracks(db, libIds, READ_LIMIT)),
    row('recently-played', 'Recently played', tracksByIds(db, libIds, recentlyPlayedIds(db, userId))),
    row('most-played', 'Most played', tracksByIds(db, libIds, mostPlayedIds(db, userId))),
  ].filter(hasSongs)

  for (const playlist of playlistsOf(db, userId)) {
    if (rows.length === MAX_ROWS) break
    const songs = tracksByIds(db, libIds, playlistSongIds(db, playlist.id))
    const playlistRow = row(`playlist-${playlist.publicId}`, playlist.name, songs)
    if (hasSongs(playlistRow)) rows.push(playlistRow)
  }
  return rows
}

function row(id: string, title: string, songs: TrackRow[]): AddonHomeRow {
  return { id, title, songs: songs.filter(playsInPlayer).slice(0, MAX_SONGS) }
}

function hasSongs(homeRow: AddonHomeRow): boolean {
  return homeRow.songs.length > 0
}

const lastPlayedAt = sql`max(${lmpPlays.playedAt})`
const playCount = sql`count(*)`

function recentlyPlayedIds(db: Db, userId: number): string[] {
  return playedIds(db, userId).orderBy(desc(lastPlayedAt)).limit(READ_LIMIT).all().map((play) => play.id)
}

function mostPlayedIds(db: Db, userId: number): string[] {
  return playedIds(db, userId)
    .orderBy(desc(playCount), desc(lastPlayedAt))
    .limit(READ_LIMIT)
    .all()
    .map((play) => play.id)
}

function playedIds(db: Db, userId: number) {
  return db
    .select({ id: lmpPlays.trackId })
    .from(lmpPlays)
    .where(eq(lmpPlays.userId, userId))
    .groupBy(lmpPlays.trackId)
}

/** The most recently changed first, as only a few fit. */
function playlistsOf(db: Db, userId: number) {
  return db
    .select({ id: lmpPlaylists.id, publicId: lmpPlaylists.publicId, name: lmpPlaylists.name })
    .from(lmpPlaylists)
    .where(eq(lmpPlaylists.userId, userId))
    .orderBy(desc(lmpPlaylists.updatedAt), desc(lmpPlaylists.id))
    .all()
}

function playlistSongIds(db: Db, playlistId: number): string[] {
  return db
    .select({ id: lmpPlaylistTracks.trackId })
    .from(lmpPlaylistTracks)
    .where(eq(lmpPlaylistTracks.playlistId, playlistId))
    .orderBy(asc(lmpPlaylistTracks.position))
    .limit(READ_LIMIT)
    .all()
    .map((entry) => entry.id)
}
