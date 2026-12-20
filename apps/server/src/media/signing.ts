import { createHmac } from 'node:crypto'
import { safeEqual } from '../auth/tokens.js'

/** What a signed link opens: a video file, a subtitle, or a picture. */
export type SignedKind = 'f' | 's' | 'a'

const SIG_LENGTH = 32 // base64url characters, 192 bits

function sign(secret: Buffer, kind: SignedKind, id: string, keyPublicId: string): string {
  return createHmac('sha256', secret).update(`${kind}:${id}:${keyPublicId}`).digest('base64url').slice(0, SIG_LENGTH)
}

/**
 * `<keyPublicId>.<signature>`: the link names the key it was made for, so the
 * server can check that key still exists. Revoking the key kills the link;
 * the raw key itself never appears in media URLs.
 */
export function linkToken(secret: Buffer, kind: SignedKind, id: string, keyPublicId: string): string {
  return `${keyPublicId}.${sign(secret, kind, id, keyPublicId)}`
}

/** The key public id the token was made for, or null if the signature is wrong. */
export function verifyLinkToken(secret: Buffer, kind: SignedKind, id: string, token: string): string | null {
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const keyPublicId = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!/^[0-9A-Za-z]{16}$/.test(keyPublicId) || sig.length !== SIG_LENGTH) return null
  return safeEqual(sig, sign(secret, kind, id, keyPublicId)) ? keyPublicId : null
}
