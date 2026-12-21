import type { Context } from 'hono'
import { visibleLibraryIds } from '../auth/access.js'
import { resolveKey } from '../auth/keys.js'
import type { AppDeps } from '../context.js'
import { ApiError } from '../http/errors.js'
import type { AlbumRow, ArtistRow, TrackRow } from '../music/catalog.js'
import { sourceUrl } from '../surfaces/provider.js'

/**
 * What Last Music Player's account API (account.ts) and its catalogue
 * (catalog.ts) share: who is calling, and how songs, albums and artists are
 * written for the Player.
 */

/** Cover links are `/v1/music/art/album_<album id>`: the Player wants 22 characters after `art/`. */
export const COVER_PREFIX = 'album_'

/** The provider name the Player shows and sends back for this server's songs. */
export const PROVIDER = 'library'

export function bearerOf(c: Context): string {
  const header = c.req.header('authorization')
  return header?.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
}

/** The signed-in person: their key, and the libraries they may see. */
export function accountAuth(deps: Pick<AppDeps, 'db' | 'now'>, c: Context) {
  const found = resolveKey(deps.db, bearerOf(c), deps.now())
  if (!found) throw new ApiError(401, 'unauthorized', 'Sign in again.')
  return { ...found, libIds: visibleLibraryIds(deps.db, found.user) }
}

export function accountShapes(sid: string) {
  const cover = (albumId: string, hasCover: number | boolean) => (hasCover ? `/v1/music/art/${COVER_PREFIX}${albumId}` : undefined)

  /** The Player's portable song, as the library and its edits carry it. */
  const trackJson = (t: TrackRow) => ({
    id: t.id,
    title: t.title,
    artist: t.artistName,
    album: t.albumName,
    genre: t.genre ?? undefined,
    artworkUrl: cover(t.albumId, t.albumHasCover),
    provider: PROVIDER,
    sourceUrl: sourceUrl(sid, 'track', t.id),
    catalogId: t.id,
    albumCatalogId: t.albumId,
    artistCatalogId: t.artistId,
    durationSec: t.durationMs ? t.durationMs / 1000 : undefined,
  })

  /**
   * Catalogue items: rows on Home and the album and artist pages they open.
   * The song's `id` is its library id, so a song played or liked from Home
   * is the same song as in the library.
   */
  const songItem = (t: TrackRow) => ({
    resourceType: 'song',
    id: t.id,
    catalogId: t.id,
    provider: PROVIDER,
    title: t.title,
    artistName: t.artistName,
    albumName: t.albumName,
    durationMs: t.durationMs ?? undefined,
    sourceUrl: sourceUrl(sid, 'track', t.id),
    artworkUrl: cover(t.albumId, t.albumHasCover),
    albumCatalogId: t.albumId,
    artistCatalogId: t.artistId,
    genreNames: t.genre ? [t.genre] : [],
  })

  const albumItem = (a: AlbumRow) => ({
    resourceType: 'album',
    catalogId: a.id,
    title: a.name,
    artistName: a.artistName,
    artworkUrl: cover(a.id, a.hasCover),
    sourceUrl: sourceUrl(sid, 'album', a.id),
    trackCount: a.trackCount,
    genreNames: a.genre ? [a.genre] : [],
    ...(a.year ? { releaseDate: String(a.year) } : {}),
  })

  const artistItem = (a: Pick<ArtistRow, 'id' | 'name'>, artworkUrl?: string) => ({
    resourceType: 'artist',
    catalogId: a.id,
    title: a.name,
    artworkUrl,
    sourceUrl: sourceUrl(sid, 'artist', a.id),
  })

  /** Only the year is known from tags; up to six songs is a single or an EP, as on the Provider API. */
  const releaseType = (a: AlbumRow) => (a.trackCount <= 3 ? 'single' : a.trackCount <= 6 ? 'ep' : 'album')

  /** An album as provider-style pages and search list it (they open the album by its catalogId). */
  const releaseJson = (a: AlbumRow) => ({
    catalogId: a.id,
    name: a.name,
    artistName: a.artistName,
    provider: PROVIDER,
    sourceUrl: sourceUrl(sid, 'album', a.id),
    artworkUrl: cover(a.id, a.hasCover),
    releaseType: releaseType(a),
    trackCount: a.trackCount,
    ...(a.year ? { releaseDate: String(a.year) } : {}),
  })

  const providerArtistJson = (a: Pick<ArtistRow, 'id' | 'name'>, artworkUrl?: string) => ({
    catalogId: a.id,
    name: a.name,
    provider: PROVIDER,
    sourceUrl: sourceUrl(sid, 'artist', a.id),
    artworkUrl,
  })

  return { cover, trackJson, songItem, albumItem, artistItem, releaseJson, releaseType, providerArtistJson }
}
