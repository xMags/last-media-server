import path from 'node:path'
import { and, count, eq, sum } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newPublicId } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { LIBRARY_KINDS, albums, libraries, libraryFolders, mediaFiles, titles } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { type FolderSummary, isWithin, listSubfolders, resolveMediaFolder, summarizeFolder } from '../library/folders.js'
import { AUDIO_EXTENSIONS } from '../library/music.js'
import { VIDEO_EXTENSIONS } from '../library/parse.js'
import { requireOwner } from './middleware.js'

const Folders = z.array(z.string().min(1).max(1024)).min(1).max(20)

const CreateBody = z.object({
  name: z.string().trim().min(1).max(64),
  kind: z.enum(LIBRARY_KINDS),
  folders: Folders,
})

const UpdateBody = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  folders: Folders.optional(),
})

type LibraryRow = typeof libraries.$inferSelect

export function libraryRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  const find = (publicId: string): LibraryRow => {
    const lib = db.select().from(libraries).where(eq(libraries.publicId, publicId)).get()
    if (!lib) throw new ApiError(404, 'not_found', "That library doesn't exist.")
    return lib
  }

  /** Resolves folders to real paths inside the media root. Folders the library already has are kept as stored, so an unplugged drive doesn't block an edit. */
  const resolveAll = async (input: string[], keep: string[] = []) => {
    const folders = [...new Set(await Promise.all(input.map((f) => (keep.includes(f) ? f : resolveMediaFolder(deps.env.mediaRoot, f)))))]
    for (const f of folders) {
      if (folders.some((g) => g !== f && isWithin(g, f))) throw new ApiError(400, 'folder_nested', `${path.basename(f)} is inside another folder you picked.`)
    }
    return folders
  }

  /** Other libraries with a folder that is, holds, or sits inside one of these: their files would be scanned twice. */
  const overlapping = (dbx: Pick<typeof db, 'select'>, folders: string[], exceptLibraryId?: number) =>
    dbx
      .select({ path: libraryFolders.path, libraryId: libraryFolders.libraryId, name: libraries.name })
      .from(libraryFolders)
      .innerJoin(libraries, eq(libraries.id, libraryFolders.libraryId))
      .all()
      .filter((o) => o.libraryId !== exceptLibraryId && folders.some((f) => isWithin(o.path, f) || isWithin(f, o.path)))

  /**
   * Checks run inside the write transaction: better-sqlite3 runs it
   * synchronously, so a second request can't add the same folder or name
   * between the check and the write.
   */
  const assertFree = (tx: Pick<typeof db, 'select'>, opts: { folders?: string[]; name?: string; exceptLibraryId?: number }) => {
    if (opts.folders) {
      const clash = overlapping(tx, opts.folders, opts.exceptLibraryId)[0]
      if (clash) throw new ApiError(409, 'folder_in_use', `${path.basename(clash.path)} overlaps a folder of ${clash.name}.`)
    }
    if (opts.name) {
      const wanted = opts.name.toLowerCase()
      const taken = tx.select({ id: libraries.id, name: libraries.name }).from(libraries).all()
        .find((l) => l.id !== opts.exceptLibraryId && l.name.toLowerCase() === wanted)
      if (taken) throw new ApiError(409, 'name_taken', `There is already a library called ${taken.name}.`)
    }
  }

  const toDto = (lib: LibraryRow) => {
    const folders = db.select({ path: libraryFolders.path }).from(libraryFolders).where(eq(libraryFolders.libraryId, lib.id)).all()
    const files = db
      .select({ n: count(), bytes: sum(mediaFiles.size) })
      .from(mediaFiles)
      .where(eq(mediaFiles.libraryId, lib.id))
      .get()
    const unmatched = db
      .select({ n: count() })
      .from(mediaFiles)
      .where(and(eq(mediaFiles.libraryId, lib.id), eq(mediaFiles.status, 'unmatched')))
      .get()
    // Music counts albums; films and TV count titles.
    const titleCount = lib.kind === 'music'
      ? db.select({ n: count() }).from(albums).where(eq(albums.libraryId, lib.id)).get()
      : db.select({ n: count() }).from(titles).where(eq(titles.libraryId, lib.id)).get()
    const progress = deps.scanner.progress()
    return {
      id: lib.publicId,
      name: lib.name,
      kind: lib.kind,
      folders: folders.map((f) => f.path),
      files: files?.n ?? 0,
      bytes: Number(files?.bytes ?? 0),
      titles: titleCount?.n ?? 0,
      unmatched: unmatched?.n ?? 0,
      /** Other libraries sharing a folder with this one (from before overlaps were refused). */
      overlaps: [...new Set(overlapping(db, folders.map((f) => f.path), lib.id).map((o) => o.name))],
      lastScanAt: lib.lastScanAt?.toISOString() ?? null,
      lastScanError: lib.lastScanError,
      scan: progress.running?.libraryId === lib.publicId ? progress.running : progress.queued.includes(lib.publicId) ? 'queued' : null,
    }
  }

  app.get('/', (c) => c.json(db.select().from(libraries).orderBy(libraries.createdAt).all().map(toDto)))

  app.post('/', async (c) => {
    const body = await readJson(c, CreateBody)
    const folders = await resolveAll(body.folders)
    const lib = db.transaction((tx) => {
      assertFree(tx, { folders, name: body.name })
      const row = tx.insert(libraries).values({ publicId: newPublicId(), name: body.name, kind: body.kind, createdAt: deps.now() }).returning().get()
      tx.insert(libraryFolders).values(folders.map((p) => ({ libraryId: row.id, path: p }))).run()
      return row
    })
    deps.scanner.enqueue(lib.id)
    deps.onConfigChanged()
    return c.json(toDto(lib), 201)
  })

  app.patch('/:id', async (c) => {
    const body = await readJson(c, UpdateBody)
    const lib = find(c.req.param('id'))
    const current = db.select({ path: libraryFolders.path }).from(libraryFolders).where(eq(libraryFolders.libraryId, lib.id)).all().map((f) => f.path)
    const folders = body.folders ? await resolveAll(body.folders, current) : null
    db.transaction((tx) => {
      assertFree(tx, { folders: folders ?? undefined, name: body.name, exceptLibraryId: lib.id })
      if (body.name) tx.update(libraries).set({ name: body.name }).where(eq(libraries.id, lib.id)).run()
      if (folders) {
        tx.delete(libraryFolders).where(eq(libraryFolders.libraryId, lib.id)).run()
        tx.insert(libraryFolders).values(folders.map((p) => ({ libraryId: lib.id, path: p }))).run()
      }
    })
    if (folders) {
      deps.scanner.enqueue(lib.id)
      deps.onConfigChanged()
    }
    return c.json(toDto(find(lib.publicId)))
  })

  /** Removes the library from the server. The media files on disk are not touched. */
  app.delete('/:id', (c) => {
    const lib = find(c.req.param('id'))
    deps.scanner.stop(lib.id)
    db.delete(libraries).where(eq(libraries.id, lib.id)).run()
    deps.onConfigChanged()
    return c.body(null, 204)
  })

  app.post('/:id/scan', (c) => {
    const lib = find(c.req.param('id'))
    deps.scanner.enqueue(lib.id)
    return c.json(toDto(lib), 202)
  })

  app.delete('/:id/scan', (c) => {
    const lib = find(c.req.param('id'))
    deps.scanner.stop(lib.id)
    return c.body(null, 204)
  })

  return app
}

/** How long the picker waits for folder counts before showing what it has. */
const SUMMARY_BUDGET_MS = 2500
const SUMMARY_TTL_MS = 60_000

/** Folder picker for the Add and Edit library dialogs. */
export function browseRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))
  // Recent counts, so going back and forth in the picker doesn't walk the same folders again.
  const cache = new Map<string, { at: number; summary: FolderSummary }>()
  const summary = async (dir: string, deadline: number): Promise<FolderSummary> => {
    const hit = cache.get(dir)
    if (hit && Date.now() - hit.at < SUMMARY_TTL_MS) return hit.summary
    const s = await summarizeFolder(dir, deadline, VIDEO_EXTENSIONS, AUDIO_EXTENSIONS)
    if (s.complete) {
      if (cache.size > 500) cache.delete(cache.keys().next().value!)
      cache.set(dir, { at: Date.now(), summary: s })
    }
    return s
  }

  app.get('/', async (c) => {
    const root = await resolveMediaFolder(deps.env.mediaRoot, '.')
    const dir = await resolveMediaFolder(deps.env.mediaRoot, c.req.query('path') || '.')
    const names = await listSubfolders(dir)
    const owners = deps.db
      .select({ path: libraryFolders.path, id: libraries.publicId, name: libraries.name })
      .from(libraryFolders)
      .innerJoin(libraries, eq(libraries.id, libraryFolders.libraryId))
      .all()
    /** The library a folder already belongs to (it, or a folder above it, is one of its folders). */
    const libraryOf = (p: string) => {
      const o = owners.find((x) => isWithin(x.path, p))
      return o ? { id: o.id, name: o.name } : null
    }
    /** Libraries with a folder inside this one: picking it would scan their files twice. */
    const holds = (p: string) => [...new Set(owners.filter((o) => o.path !== p && isWithin(p, o.path)).map((o) => o.id))]

    const deadline = Date.now() + SUMMARY_BUDGET_MS
    const folders = names.map((name) => ({ name, path: path.join(dir, name) }))
    // A few at a time: network shares answer slowly to many parallel reads.
    const summaries: FolderSummary[] = new Array(folders.length)
    let next = 0
    const worker = async () => {
      while (next < folders.length) {
        const i = next++
        summaries[i] = await summary(folders[i]!.path, deadline)
      }
    }
    const [here] = await Promise.all([summary(dir, deadline), ...Array.from({ length: 4 }, worker)])
    const hasFolders = await Promise.all(folders.map(async (f) => (await listSubfolders(f.path)).length > 0))

    const crumbs: Array<{ name: string; path: string }> = []
    for (let p = dir; ; p = path.dirname(p)) {
      crumbs.unshift({ name: p === root ? 'Media' : path.basename(p), path: p })
      if (p === root || path.dirname(p) === p) break
    }
    return c.json({
      root,
      path: dir,
      parent: dir === root ? null : path.dirname(dir),
      crumbs,
      here: { ...here, library: libraryOf(dir), holds: holds(dir) },
      folders: folders.map((f, i) => ({
        ...f,
        ...summaries[i]!,
        hasFolders: hasFolders[i]!,
        library: libraryOf(f.path),
        holds: holds(f.path),
      })),
    })
  })
  return app
}
