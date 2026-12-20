import { and, eq, isNotNull } from 'drizzle-orm'
import { openText, sealText } from '../auth/crypto.js'
import { generateKey } from '../auth/keys.js'
import { newPublicId } from '../auth/tokens.js'
import type { Db } from '../db/client.js'
import { accessKeys } from '../db/schema.js'

/**
 * The access key behind a member's Halo sign-in. The server's own files reach
 * Halo through the same add-on as always, and that add-on's links are tied to
 * a key, so each member signed in to Halo gets one, made on first use and
 * listed with their other keys as "Halo sign-in". Removing it ends the links
 * it signed; the next request from Halo makes a new one.
 *
 * The key itself is kept sealed with the server secret (as Subsonic keys are),
 * because the server has to build the add-on address for the member.
 */

export const HALO_KEY_LABEL = 'Halo sign-in'
const HALO_KEY_PURPOSE = 'halo-account-key'

export function haloAccessKey(db: Db, secret: Buffer, userId: number, now: Date): string {
  // One synchronous transaction: two first requests at once still make one key.
  return db.transaction((tx) => {
    const found = tx
      .select({ secretEnc: accessKeys.secretEnc })
      .from(accessKeys)
      .where(and(eq(accessKeys.userId, userId), eq(accessKeys.app, 'halo'), eq(accessKeys.label, HALO_KEY_LABEL), isNotNull(accessKeys.secretEnc)))
      .get()
    const plain = found?.secretEnc ? openText(secret, HALO_KEY_PURPOSE, found.secretEnc) : null
    if (plain) return plain
    const fresh = generateKey()
    tx.insert(accessKeys)
      .values({
        publicId: newPublicId(),
        userId,
        label: HALO_KEY_LABEL,
        app: 'halo',
        keyHash: fresh.hash,
        last4: fresh.last4,
        secretEnc: sealText(secret, HALO_KEY_PURPOSE, fresh.key),
        createdAt: now,
      })
      .run()
    return fresh.key
  })
}
