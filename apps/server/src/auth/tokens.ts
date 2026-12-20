import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/**
 * Uniform random string over `alphabet`. Bytes at or above the largest multiple
 * of the alphabet size are rejected so no character is more likely than another.
 */
export function randomString(length: number, alphabet: string = BASE62): string {
  const n = alphabet.length
  const limit = 256 - (256 % n)
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue
      out += alphabet[byte % n]
      if (out.length === length) break
    }
  }
  return out
}

/** Random id safe to show clients: 16 base62 characters, about 95 bits. */
export function newPublicId(): string {
  return randomString(16)
}

/** 32 random bytes as base64url, for session cookies. */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Constant-time string comparison (hashes first, so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest()
  const hb = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}
