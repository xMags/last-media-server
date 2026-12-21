import fs from 'node:fs'
import { getSetting } from '../config/settings.js'
import type { Db } from '../db/client.js'
import { libraries, libraryFolders } from '../db/schema.js'
import type { Logger } from '../log.js'
import type { Scanner } from './scanner.js'

const DEBOUNCE_MS = 15_000
const TICK_MS = 5 * 60 * 1000

/**
 * Starts scans without the owner asking: when watched folders change (after a
 * quiet period, so a big copy triggers one scan), and on the full-rescan
 * schedule, because change events don't arrive from many network shares.
 */
export class ScanScheduler {
  private watchers = new Map<string, fs.FSWatcher>()
  private timers = new Map<number, NodeJS.Timeout>()
  private tick: NodeJS.Timeout | null = null

  constructor(
    private readonly db: Db,
    private readonly scanner: Scanner,
    private readonly log: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    this.refresh()
    this.tick = setInterval(() => {
      this.refresh()
      this.scheduleDue()
    }, TICK_MS)
    this.tick.unref()
    this.scheduleDue()
  }

  stop(): void {
    if (this.tick) clearInterval(this.tick)
    for (const w of this.watchers.values()) w.close()
    for (const t of this.timers.values()) clearTimeout(t)
    this.watchers.clear()
    this.timers.clear()
  }

  /** Re-reads library folders and the watch setting; call after libraries or settings change. */
  refresh(): void {
    const enabled = getSetting(this.db, 'watchFolders')
    const folders = enabled
      ? this.db.select({ path: libraryFolders.path, libraryId: libraryFolders.libraryId }).from(libraryFolders).all()
      : []
    const wanted = new Map(folders.map((f) => [`${f.libraryId}:${f.path}`, f]))
    for (const [key, w] of this.watchers) {
      if (!wanted.has(key)) {
        w.close()
        this.watchers.delete(key)
      }
    }
    for (const [key, f] of wanted) {
      if (this.watchers.has(key)) continue
      try {
        const w = fs.watch(f.path, { recursive: true, persistent: false }, () => this.changed(f.libraryId))
        w.on('error', () => {
          w.close()
          this.watchers.delete(key)
        })
        this.watchers.set(key, w)
      } catch (err) {
        this.log.debug('Folder not watched', { folder: f.path, error: (err as Error).message })
      }
    }
  }

  private changed(libraryId: number): void {
    const existing = this.timers.get(libraryId)
    if (existing) clearTimeout(existing)
    const t = setTimeout(() => {
      this.timers.delete(libraryId)
      this.scanner.enqueue(libraryId)
    }, DEBOUNCE_MS)
    t.unref()
    this.timers.set(libraryId, t)
  }

  private scheduleDue(): void {
    const hours = getSetting(this.db, 'rescanHours')
    if (hours <= 0) return
    const cutoff = this.now().getTime() - hours * 60 * 60 * 1000
    for (const lib of this.db.select({ id: libraries.id, lastScanAt: libraries.lastScanAt }).from(libraries).all()) {
      // A library being scanned gets its new time when that scan ends; asking again would scan it twice.
      if (this.scanner.isBusy(lib.id)) continue
      if (!lib.lastScanAt || lib.lastScanAt.getTime() <= cutoff) this.scanner.enqueue(lib.id)
    }
  }
}
