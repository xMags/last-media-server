import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

/** Purpose label for Subsonic keys, kept here so key creation needn't load the Subsonic API. */
export const SUBSONIC_KEY_PURPOSE = 'subsonic-key'

/**
 * Encrypts small secrets at rest with AES-256-GCM, under a key derived from
 * the server secret for one purpose only. Format: `v1.<iv>.<tag>.<data>`,
 * each part base64url. Anyone with the database but not /config/secret.key
 * learns nothing.
 */
function derive(secret: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), `lms:${purpose}`, 32))
}

export function sealText(secret: Buffer, purpose: string, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', derive(secret, purpose), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.')
}

/** Returns null for anything tampered with, sealed for another purpose, or under another secret. */
export function openText(secret: Buffer, purpose: string, sealed: string): string | null {
  const [v, iv, tag, data] = sealed.split('.')
  if (v !== 'v1' || !iv || !tag || data === undefined) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', derive(secret, purpose), Buffer.from(iv, 'base64url'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
