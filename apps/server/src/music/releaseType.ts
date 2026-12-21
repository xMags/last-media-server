import { nameKey } from '../library/music.js'
import type { AlbumRow } from './catalog.js'

export type ReleaseType = 'album' | 'single' | 'ep'

/** Without its bracketed notes: 'Goodbye (From "A Film") [Live]' → 'goodbye'. */
const plainKey = (name: string) => nameKey(name.replace(/\s*[([][^()[\]]*[)\]]/g, ' ')) || nameKey(name)

/**
 * What an album is, from its name and songs. The number of songs says little:
 * a library often holds one song of a full album. So a release is a single
 * when its name says so, or when its only song carries its name, alone or
 * after the film's ("Film - Song").
 */
export function releaseType(album: Pick<AlbumRow, 'name' | 'onlyTitle'>): ReleaseType {
  if (/[-\u2013\u2014]\s*single\s*$/i.test(album.name)) return 'single'
  if (/[-\u2013\u2014]\s*ep\s*$/i.test(album.name)) return 'ep'
  if (!album.onlyTitle) return 'album'
  const name = plainKey(album.name).replace(/\s[\u2013\u2014]\s/g, ' - ')
  const title = plainKey(album.onlyTitle).replace(/\s[\u2013\u2014]\s/g, ' - ')
  return name === title || name.endsWith(` - ${title}`) ? 'single' : 'album'
}
