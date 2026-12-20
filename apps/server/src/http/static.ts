import fs from 'node:fs'
import path from 'node:path'
import type { Context } from 'hono'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
}

/** The first folder that holds a built console, or null when none does (the API still works). */
export function findWebDir(candidates: Array<string | undefined>): string | null {
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'index.html'))) return path.resolve(dir)
  }
  return null
}

/**
 * Serves the console's built files. Unknown paths get index.html so the
 * console's own routes (/libraries, /settings…) load on refresh. Paths are
 * resolved inside the folder only; anything that escapes it is refused.
 */
export function consoleHandler(webDir: string) {
  const index = path.join(webDir, 'index.html')
  return async (c: Context) => {
    let rel: string
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname)
    } catch {
      return c.text('Bad request', 400)
    }
    const target = path.resolve(webDir, `.${path.posix.normalize(rel)}`)
    const inside = target === webDir || target.startsWith(webDir + path.sep)
    let file = index
    if (inside && target !== webDir) {
      const st = await fs.promises.stat(target).catch(() => null)
      if (st?.isFile()) file = target
      else if (rel.startsWith('/assets/')) return c.text('Not found', 404)
    }
    const body = await fs.promises.readFile(file)
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
    // Hashed asset names never change; the page itself must always be fresh.
    const cache = file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'
    const headers = { 'content-type': type, 'cache-control': cache }
    return c.req.method === 'HEAD' ? c.body(null, 200, headers) : c.body(new Uint8Array(body), 200, headers)
  }
}
