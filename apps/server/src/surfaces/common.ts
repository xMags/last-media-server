import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { linkToken } from '../media/signing.js'

/**
 * Origin the client used to reach us, for links we hand back. The forwarded
 * host and scheme count only when the owner runs a proxy or tunnel in front
 * (forwardedTrusted); otherwise the Host header the client sent is used.
 */
export function publicOrigin(c: Context, behindProxy: boolean): string {
  const url = new URL(c.req.url)
  const forwarded = (name: string) => (behindProxy ? c.req.header(name)?.split(',')[0]?.trim() : undefined)
  const proto = forwarded('x-forwarded-proto') || url.protocol.replace(':', '')
  const host = forwarded('x-forwarded-host') || c.req.header('host') || url.host
  return `${proto === 'https' ? 'https' : 'http'}://${host}`
}

/** Stable, non-secret id for this server (so two servers can sit side by side in an app). */
export function serverId(secret: Buffer): string {
  return createHash('sha256').update('server-id').update(secret).digest('hex').slice(0, 12)
}

/**
 * Where a title's pictures are, for a file name to follow. Apps keep these addresses and
 * pass them around, so they carry a signature tied to the key, never the key.
 */
export function artworkBase(secret: Buffer, origin: string, titlePublicId: string, keyPublicId: string): string {
  return `${origin}/addon/${linkToken(secret, 'a', titlePublicId, keyPublicId)}/art/${titlePublicId}`
}

/** File names for link paths: safe characters only, extension kept. */
export function linkName(file: string): string {
  const base = file.split(/[\\/]/).pop() ?? 'file'
  return encodeURIComponent(base.replace(/[^\w.\- ()[\]]+/g, '_'))
}

export function formatBytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`
  return `${Math.max(1, Math.round(n / 1e3))} KB`
}

/** Escapes `%`, `_` and `\` for a LIKE pattern used with ESCAPE '\'. */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}
