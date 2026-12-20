import { createHash } from 'node:crypto'
import type { Context } from 'hono'

/**
 * Origin the client used to reach us, for links we hand back. Forwarded
 * headers are trusted only for this: a forged value just gives the forger
 * links that don't work for them.
 */
export function publicOrigin(c: Context): string {
  const url = new URL(c.req.url)
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(':', '')
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || c.req.header('host') || url.host
  return `${proto}://${host}`
}

/** Stable, non-secret id for this server (so two servers can sit side by side in an app). */
export function serverId(secret: Buffer): string {
  return createHash('sha256').update('server-id').update(secret).digest('hex').slice(0, 12)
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
