import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { lmpLikes, lmpPlaylistTracks, lmpPlays, mediaFiles, tracks } from '../db/schema.js'

type Writer = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

/**
 * Finds files that are the same song twice (one download kept in two folders)
 * so that lists show it once. Copies share their album, title, place in it,
 * length and exact file size; another encoding of a song is not a copy. The
 * first one found is kept, and the others point to it (`copyOf`). Likes, plays
 * and playlists follow the song to the kept file, also when that file is
 * deleted later and a copy takes its place.
 */
export function markCopies(tx: Writer, libraryId: number): void {
  const songs = tx
    .select({
      id: tracks.id,
      publicId: mediaFiles.publicId,
      copyOf: tracks.copyOf,
      ignored: sql<number>`${mediaFiles.status} = 'ignored'`,
      key: sql<string>`json_array(${tracks.albumId}, ${tracks.title}, ${tracks.discNo}, ${tracks.trackNo}, ${tracks.durationMs}, ${mediaFiles.size})`,
    })
    .from(tracks)
    .innerJoin(mediaFiles, eq(mediaFiles.id, tracks.mediaFileId))
    .where(eq(tracks.libraryId, libraryId))
    .orderBy(tracks.id)
    .all()

  const present = new Set(songs.map((s) => s.publicId))
  const kept = new Map<string, string>()
  for (const song of songs) {
    // A file the owner hid neither stands in for others nor is stood in for.
    const first = song.ignored ? undefined : kept.get(song.key)
    if (!song.ignored && !first) kept.set(song.key, song.publicId)
    const copyOf = first ?? null
    if (copyOf !== song.copyOf) tx.update(tracks).set({ copyOf }).where(eq(tracks.id, song.id)).run()
    if (copyOf) moveSong(tx, song.publicId, copyOf)
    // The file this one stood behind is gone: what people did with it carries on here.
    if (song.copyOf && !present.has(song.copyOf)) moveSong(tx, song.copyOf, copyOf ?? song.publicId)
  }
}

/** Points everything people keep about a song at another file of it. */
function moveSong(tx: Writer, from: string, to: string): void {
  for (const like of tx.select().from(lmpLikes).where(eq(lmpLikes.trackId, from)).all()) {
    tx.insert(lmpLikes).values({ ...like, trackId: to }).onConflictDoNothing().run()
  }
  tx.delete(lmpLikes).where(eq(lmpLikes.trackId, from)).run()
  tx.update(lmpPlays).set({ trackId: to }).where(eq(lmpPlays.trackId, from)).run()
  for (const entry of tx.select().from(lmpPlaylistTracks).where(eq(lmpPlaylistTracks.trackId, from)).all()) {
    tx.insert(lmpPlaylistTracks).values({ ...entry, trackId: to }).onConflictDoNothing().run()
  }
  tx.delete(lmpPlaylistTracks).where(eq(lmpPlaylistTracks.trackId, from)).run()
}
