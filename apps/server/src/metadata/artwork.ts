import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { publicOnlyFetch } from '../links/http.js'
import type { Logger } from '../log.js'

/**
 * Local copies of catalogue artwork (posters, backgrounds, episode stills),
 * kept in /config/artwork so apps get them from this server, also when the
 * internet or the catalogue is down.
 *
 * Files are named by a hash of their source address, so a title whose
 * artwork changes simply gets a new file; `prune` removes ones no longer used.
 * Only real images (JPEG, PNG, WebP, GIF, checked by their first bytes) are
 * kept, with a size and time limit, so an odd catalogue answer can't fill the
 * disk or be served as something else.
 */

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
type FetchLike = typeof fetch

const MAX_BYTES = 15 * 1024 * 1024
const TIMEOUT_MS = 15_000
/** After a failure, the same address isn't tried again for this long. */
const RETRY_AFTER_MS = 60 * 60 * 1000

export function sniffImage(head: Uint8Array): ImageType | null {
  const b = head
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

export interface CachedImage {
  file: string
  type: ImageType
  size: number
}

export class ArtworkCache {
  private inflight = new Map<string, Promise<CachedImage | null>>()
  private failedAt = new Map<string, number>()

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    // Catalogue artwork is always on the internet: never let it reach the home network.
    private readonly fetchImpl: FetchLike = publicOnlyFetch,
    private readonly now: () => number = Date.now,
  ) {}

  private fileFor(url: string): string {
    return path.join(this.dir, createHash('sha256').update(url).digest('hex'))
  }

  /** The local copy, if one is already saved. Never touches the network. */
  local(url: string): CachedImage | null {
    const file = this.fileFor(url)
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const head = Buffer.alloc(12)
        fs.readSync(fd, head, 0, 12, 0)
        const type = sniffImage(head)
        return type ? { file, type, size: fs.fstatSync(fd).size } : null
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return null
    }
  }

  /** The local copy, fetched and saved first if needed. Null when it can't be had. */
  async get(url: string): Promise<CachedImage | null> {
    if (!/^https?:\/\//i.test(url)) return null
    const have = this.local(url)
    if (have) return have
    const failed = this.failedAt.get(url)
    if (failed !== undefined && this.now() - failed < RETRY_AFTER_MS) return null
    // Two apps asking for the same picture at once share one download.
    let pending = this.inflight.get(url)
    if (!pending) {
      pending = this.download(url).finally(() => this.inflight.delete(url))
      this.inflight.set(url, pending)
    }
    return pending
  }

  /** Saves several in the background, one at a time, so a big scan doesn't flood the catalogue. */
  warm(urls: Iterable<string>): Promise<void> {
    const list = [...new Set(urls)].filter((u) => !this.local(u))
    return (async () => {
      for (const u of list) await this.get(u)
    })()
  }

  /** Deletes saved files whose source address is no longer in use. */
  prune(inUse: Iterable<string>): number {
    const keep = new Set([...inUse].map((u) => path.basename(this.fileFor(u))))
    let removed = 0
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return 0
    }
    for (const name of names) {
      // Leftover partial downloads are removed too.
      if (keep.has(name)) continue
      if (!/^[0-9a-f]{64}(\.part-\w+)?$/.test(name)) continue
      try {
        fs.rmSync(path.join(this.dir, name))
        removed++
      } catch {
        // In use or already gone; the next prune tries again.
      }
    }
    return removed
  }

  private async download(url: string): Promise<CachedImage | null> {
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'image/*', 'user-agent': 'LastMediaServer' } })
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        throw new Error(`HTTP ${res.status}`)
      }
      if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
        await res.body.cancel()
        throw new Error('too large')
      }
      const chunks: Uint8Array[] = []
      let total = 0
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_BYTES) {
          await reader.cancel()
          throw new Error('too large')
        }
        chunks.push(value)
      }
      const data = Buffer.concat(chunks)
      const type = sniffImage(data.subarray(0, 12))
      if (!type) throw new Error('not an image')
      fs.mkdirSync(this.dir, { recursive: true })
      const file = this.fileFor(url)
      // Written whole, then renamed, so a reader never sees half a picture.
      const part = `${file}.part-${process.pid}${Math.random().toString(36).slice(2, 8)}`
      fs.writeFileSync(part, data)
      fs.renameSync(part, file)
      this.failedAt.delete(url)
      return { file, type, size: data.length }
    } catch (err) {
      this.failedAt.set(url, this.now())
      this.log.debug('Artwork not saved', { url, error: (err as Error).message })
      return null
    }
  }
}
