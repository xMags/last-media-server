import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { and, asc, desc, eq, isNull, ne } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { mediaFiles, titles } from '../db/schema.js'
import type { Logger } from '../log.js'
import { sniffImage } from '../metadata/artwork.js'

/**
 * Pictures taken from a title's own video, for titles the catalogue has no
 * artwork for (home videos, clips, anything without a match).
 *
 * Two pictures come from one frame: a tall poster (the whole frame over a
 * blurred copy of itself, because apps crop posters to a tall card) and the
 * plain wide frame for backgrounds. They live in /config/stills, named by a
 * hash of the file's id, size and change time, so a changed file gets new
 * pictures and `prune` removes the old ones.
 */

export type StillKind = 'poster' | 'wide'

export interface StillSource {
  publicId: string
  path: string
  size: number
  mtimeMs: number
  durationSec: number | null
}

export interface StillImage {
  file: string
  size: number
}

/** Writes both pictures of one frame. Resolves false when no picture could be made. */
export type StillMaker = (input: string, atSec: number, out: Record<StillKind, string>) => Promise<boolean>

const KINDS: readonly StillKind[] = ['poster', 'wide']
const MAX_BYTES = 5 * 1024 * 1024
/** After a failure, the same file isn't tried again for this long. */
const RETRY_AFTER_MS = 60 * 60 * 1000
const NAME = /^([0-9a-f]{32})\.(poster|wide)\.jpg(\.part-\w+)?$/

/**
 * Where in the video to look: a fifth of the way in, past fades and title
 * cards; 10 s when the length is unknown; the start for very short clips.
 */
export function stillTime(durationSec: number | null): number {
  if (durationSec === null || !Number.isFinite(durationSec)) return 10
  if (durationSec < 2) return 0
  return Math.round(Math.min(durationSec * 0.2, durationSec - 1) * 10) / 10
}

export class VideoStills {
  private inflight = new Map<string, Promise<void>>()
  private failedAt = new Map<string, number>()
  private active = 0
  private waiting: Array<() => void> = []

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    private readonly maker: StillMaker,
    private readonly now: () => number = Date.now,
    private readonly concurrency = 2,
  ) {}

  /** The file's name stem: a hash, so no ids or paths end up in file names. */
  keyOf(src: StillSource): string {
    return createHash('sha256').update(`${src.publicId}:${src.size}:${src.mtimeMs}`).digest('hex').slice(0, 32)
  }

  private fileFor(key: string, kind: StillKind): string {
    return path.join(this.dir, `${key}.${kind}.jpg`)
  }

  /** The saved picture, if there is one. Never runs ffmpeg. */
  local(src: StillSource, kind: StillKind): StillImage | null {
    return readJpeg(this.fileFor(this.keyOf(src), kind))
  }

  /** The picture, made first if needed. Null when the video gives none. */
  async get(src: StillSource, kind: StillKind): Promise<StillImage | null> {
    const have = this.local(src, kind)
    if (have) return have
    const key = this.keyOf(src)
    const failed = this.failedAt.get(key)
    if (failed !== undefined && this.now() - failed < RETRY_AFTER_MS) return null
    // Two requests for the same title share one ffmpeg run.
    let pending = this.inflight.get(key)
    if (!pending) {
      pending = this.queued(() => this.make(src, key)).finally(() => this.inflight.delete(key))
      this.inflight.set(key, pending)
    }
    await pending
    return this.local(src, kind)
  }

  /** Makes the missing ones in the background, a few at a time. */
  async warm(sources: Iterable<StillSource>): Promise<void> {
    const todo = [...sources].filter((s) => !this.local(s, 'poster') || !this.local(s, 'wide'))
    await Promise.all(todo.map((s) => this.get(s, 'poster')))
  }

  /** Deletes pictures of files no longer in use (changed, removed, or now with catalogue art). */
  prune(inUse: Iterable<StillSource>): number {
    const keep = new Set([...inUse].map((s) => this.keyOf(s)))
    for (const key of this.inflight.keys()) keep.add(key)
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return 0
    }
    let removed = 0
    for (const name of names) {
      const m = NAME.exec(name)
      if (!m || keep.has(m[1]!)) continue
      try {
        fs.rmSync(path.join(this.dir, name))
        removed++
      } catch {
        // In use or already gone; the next prune tries again.
      }
    }
    return removed
  }

  private async queued<T>(task: () => Promise<T>): Promise<T> {
    // A finishing task hands its slot straight to the next waiter, so `active` never passes the limit.
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve))
    else this.active++
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  private async make(src: StillSource, key: string): Promise<void> {
    const tag = `${process.pid}${Math.random().toString(36).slice(2, 8)}`
    const parts = { poster: `${this.fileFor(key, 'poster')}.part-${tag}`, wide: `${this.fileFor(key, 'wide')}.part-${tag}` }
    const at = stillTime(src.durationSec)
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      // A guessed time past the end gives no frame; the start always has one.
      let ok = (await this.maker(src.path, at, parts)) && bothJpeg(parts)
      if (!ok && at > 0) ok = (await this.maker(src.path, 0, parts)) && bothJpeg(parts)
      if (!ok) throw new Error('no picture')
      // Written whole, then renamed, so a reader never sees half a picture.
      for (const kind of KINDS) fs.renameSync(parts[kind], this.fileFor(key, kind))
      this.failedAt.delete(key)
    } catch (err) {
      this.failedAt.set(key, this.now())
      this.log.debug('No still made', { file: path.basename(src.path), error: (err as Error).message })
    } finally {
      for (const kind of KINDS) fs.rmSync(parts[kind], { force: true })
    }
  }
}

function readJpeg(file: string): StillImage | null {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const head = Buffer.alloc(12)
      fs.readSync(fd, head, 0, 12, 0)
      const size = fs.fstatSync(fd).size
      return sniffImage(head) === 'image/jpeg' && size <= MAX_BYTES ? { file, size } : null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function bothJpeg(parts: Record<StillKind, string>): boolean {
  return KINDS.every((k) => readJpeg(parts[k]) !== null)
}

/** The most pixels a frame may have, a little over 8K. ffmpeg refuses larger ones, which could fill the memory. */
const MAX_FRAME_PIXELS = 40_000_000
/** Frames are shrunk to fit a square of this many pixels a side: more than either picture needs. */
const WORKING_SIDE = 1920
const SHRINK = `min(1,${WORKING_SIDE}/max(iw*sar,ih))`

/**
 * One frame, chosen as the clearest of about a second of video from the
 * start time, turned into the 600x900 poster and a wide frame up to 1280 px.
 * Shrunk first, because `thumbnail` holds all the frames it chooses from.
 */
const FILTER = [
  `[0:v]scale='max(2,trunc(iw*sar*${SHRINK}/2)*2)':'max(2,trunc(ih*${SHRINK}))',setsar=1,thumbnail=24,split=3[a][b][c]`,
  '[a]scale=600:900:force_original_aspect_ratio=increase,crop=600:900,boxblur=24:2,eq=brightness=-0.08[bg]',
  '[b]scale=600:900:force_original_aspect_ratio=decrease[fg]',
  '[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[poster]',
  "[c]scale='min(1280,iw)':-2,setsar=1[wide]",
].join(';')

/** Runs ffmpeg (no shell; the path comes from the database) with a time limit. */
export function createFfmpegStillMaker(log: Logger, binary = 'ffmpeg', timeoutMs = 30_000): StillMaker {
  let missing = false
  return (input, atSec, out) =>
    new Promise((resolve) => {
      if (missing) return resolve(false)
      const args = [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2',
        '-max_pixels', String(MAX_FRAME_PIXELS), '-ss', String(atSec), '-i', input, '-an', '-sn', '-dn',
        '-filter_complex', FILTER,
        '-map', '[poster]', '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-update', '1', out.poster,
        '-map', '[wide]', '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-update', '1', out.wide,
      ]
      execFile(binary, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (err) => {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          missing = true
          log.info('ffmpeg not found; titles without artwork get no pictures from their video')
        }
        resolve(!err)
      })
    })
}

/** The file a title's pictures come from: its largest playable one. */
export function stillSourceFor(db: Db, titleId: number): StillSource | null {
  const f = db
    .select({ publicId: mediaFiles.publicId, path: mediaFiles.path, size: mediaFiles.size, mtimeMs: mediaFiles.mtimeMs, probe: mediaFiles.probe })
    .from(mediaFiles)
    .where(and(eq(mediaFiles.titleId, titleId), ne(mediaFiles.status, 'ignored')))
    .orderBy(desc(mediaFiles.size), asc(mediaFiles.id))
    .limit(1)
    .get()
  if (!f) return null
  let durationSec: number | null = null
  try {
    const d = f.probe ? (JSON.parse(f.probe) as { durationSec?: unknown }).durationSec : null
    if (typeof d === 'number' && Number.isFinite(d)) durationSec = d
  } catch {
    // Unreadable probe: the length is just unknown.
  }
  return { publicId: f.publicId, path: f.path, size: f.size, mtimeMs: f.mtimeMs, durationSec }
}

/** Sources for every title without a catalogue poster, in one library or all. */
export function stillSources(db: Db, libraryId?: number): StillSource[] {
  const where = libraryId === undefined ? isNull(titles.poster) : and(isNull(titles.poster), eq(titles.libraryId, libraryId))
  return db
    .select({ id: titles.id })
    .from(titles)
    .where(where)
    .all()
    .map((t) => stillSourceFor(db, t.id))
    .filter((s): s is StillSource => s !== null)
}
