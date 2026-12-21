import { createHmac } from 'node:crypto'
import { safeEqual } from '../auth/tokens.js'

/**
 * Stream links for Last Music Player's account API. The Player plays them with
 * no other credential, so each one is signed with the server secret and tied
 * to the key it was made for: `media_token=stream.<expiry ms>.<key id>.<sig>`.
 * The Player reads the expiry (the part after the first dot) to know when to
 * ask for a fresh link; deleting the key ends every link made for it.
 */

/** Long enough for a long album track with pauses; the Player asks again within 30 s of expiry. */
export const STREAM_LINK_TTL_MS = 6 * 60 * 60 * 1000

const SIG_LENGTH = 32 // base64url characters, 192 bits

function sign(secret: Buffer, trackId: string, keyPublicId: string, expiresAt: number): string {
  return createHmac('sha256', secret).update(`lmp-stream:${trackId}:${keyPublicId}:${expiresAt}`).digest('base64url').slice(0, SIG_LENGTH)
}

export function streamToken(secret: Buffer, trackId: string, keyPublicId: string, expiresAt: number): string {
  return `stream.${expiresAt}.${keyPublicId}.${sign(secret, trackId, keyPublicId, expiresAt)}`
}

/** The key public id the token was made for, or null when it is malformed, forged or expired. */
export function verifyStreamToken(secret: Buffer, trackId: string, token: string, now: number): string | null {
  const m = /^stream\.(\d{1,15})\.([0-9A-Za-z]{16})\.([A-Za-z0-9_-]{32})$/.exec(token)
  if (!m) return null
  const expiresAt = Number(m[1])
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null
  return safeEqual(m[3]!, sign(secret, trackId, m[2]!, expiresAt)) ? m[2]! : null
}
