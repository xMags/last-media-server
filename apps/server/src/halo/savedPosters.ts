import type { Db } from '../db/client.js'
import { titles } from '../db/schema.js'
import { artworkBase } from '../surfaces/common.js'

/**
 * Halo saves a title's poster address with the member's library and history. For this
 * server's own titles that address is signed with the member's key, which a password
 * change ends, so saved ones are signed again as they are sent.
 */

const OWN_POSTER = /^https?:\/\/[^/]+\/addon\/[^/]+\/art\/([0-9A-Za-z]{16})\/([\w-]+\.jpg)$/

export interface PosterLinks {
  db: Db
  secret: Buffer
  origin: string
  keyPublicId: string
}

export function withFreshPosters<T extends { poster?: string }>(items: T[], links: PosterLinks): T[] {
  if (!items.some((item) => OWN_POSTER.test(item.poster ?? ''))) return items

  // Another server a member added has addresses of the same shape; only titles found here are ours.
  const ownTitles = new Set(links.db.select({ id: titles.publicId }).from(titles).all().map((t) => t.id))
  return items.map((item) => {
    const [, titleId, file] = OWN_POSTER.exec(item.poster ?? '') ?? []
    if (!titleId || !ownTitles.has(titleId)) return item
    return { ...item, poster: `${artworkBase(links.secret, links.origin, titleId, links.keyPublicId)}/${file}` }
  })
}
