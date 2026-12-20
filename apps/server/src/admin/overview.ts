import { and, count, desc, eq, gte, inArray, isNotNull, ne, sum } from 'drizzle-orm'
import { Hono } from 'hono'
import type { AppDeps, AppEnv } from '../context.js'
import { albums, libraries, mediaFiles, titles, tracks, users } from '../db/schema.js'
import type { ProbeInfo } from '../library/probe.js'
import { qualityLabel } from '../library/probe.js'
import { VERSION } from '../version.js'
import { requireOwner } from './middleware.js'

export function overviewRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  app.get('/', (c) => {
    const titleCount = (type: 'movie' | 'show') => db.select({ n: count() }).from(titles).where(eq(titles.type, type)).get()?.n ?? 0
    const showLibs = db.select({ id: libraries.id }).from(libraries).where(eq(libraries.kind, 'shows'))
    const episodes = db
      .select({ n: count() })
      .from(mediaFiles)
      .where(and(inArray(mediaFiles.libraryId, showLibs), isNotNull(mediaFiles.episode), ne(mediaFiles.status, 'ignored')))
      .get()?.n ?? 0
    const storage = Number(db.select({ b: sum(mediaFiles.size) }).from(mediaFiles).get()?.b ?? 0)
    const dayAgo = new Date(deps.now().getTime() - 24 * 60 * 60 * 1000)
    const userCount = db.select({ n: count() }).from(users).get()?.n ?? 0
    const activeToday = db.select({ n: count() }).from(users).where(gte(users.lastActiveAt, dayAgo)).get()?.n ?? 0
    const attention = db.select({ n: count() }).from(mediaFiles).where(eq(mediaFiles.status, 'unmatched')).get()?.n ?? 0

    const recent = db
      .select({ file: mediaFiles, title: titles, library: libraries, track: tracks })
      .from(mediaFiles)
      .innerJoin(libraries, eq(libraries.id, mediaFiles.libraryId))
      .leftJoin(titles, eq(titles.id, mediaFiles.titleId))
      .leftJoin(tracks, eq(tracks.mediaFileId, mediaFiles.id))
      .where(ne(mediaFiles.status, 'ignored'))
      .orderBy(desc(mediaFiles.addedAt))
      .limit(8)
      .all()

    return c.json({
      version: VERSION,
      totals: {
        films: titleCount('movie'),
        shows: titleCount('show'),
        episodes,
        albums: db.select({ n: count() }).from(albums).get()?.n ?? 0,
        tracks: db.select({ n: count() }).from(tracks).get()?.n ?? 0,
        bytes: storage,
        users: userCount,
        activeToday,
        attention,
      },
      scan: deps.scanner.progress(),
      recent: recent.map((r) => {
        const probe = r.file.probe ? (JSON.parse(r.file.probe) as ProbeInfo) : null
        const ep = r.file.episode !== null ? ` · S${r.file.season} E${r.file.episode}` : ''
        return {
          id: r.file.publicId,
          title: r.title ? `${r.title.name}${ep}` : r.track ? `${r.track.title}` : r.file.path.split(/[\\/]/).pop(),
          library: r.library.name,
          quality: qualityLabel(probe) ?? audioLabel(r.track),
          bytes: r.file.size,
          addedAt: r.file.addedAt.toISOString(),
        }
      }),
    })
  })

  return app
}

/** `FLAC · 44.1 kHz` for a track, from its tags; null when nothing is known. */
function audioLabel(t: { codec: string | null; sampleRate: number | null } | null): string | null {
  if (!t?.codec) return null
  const rate = t.sampleRate ? ` · ${Number((t.sampleRate / 1000).toFixed(1))} kHz` : ''
  return `${t.codec.toUpperCase()}${rate}`
}
