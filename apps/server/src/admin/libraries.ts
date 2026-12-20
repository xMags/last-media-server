import path from 'node:path'
import { and, count, eq, sum } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { newPublicId } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { LIBRARY_KINDS, albums, libraries, libraryFolders, mediaFiles, titles } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { listSubfolders, resolveMediaFolder } from '../library/folders.js'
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

  const resolveAll = async (input: string[]) => [...new Set(await Promise.all(input.map((f) => resolveMediaFolder(deps.env.mediaRoot, f))))]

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
    const folders = body.folders ? await resolveAll(body.folders) : null
    db.transaction((tx) => {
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

/** Folder picker for the setup wizard and the Add library dialog. */
export function browseRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))
  app.get('/', async (c) => {
    const root = await resolveMediaFolder(deps.env.mediaRoot, '.')
    const dir = await resolveMediaFolder(deps.env.mediaRoot, c.req.query('path') || '.')
    const names = await listSubfolders(dir)
    return c.json({
      root,
      path: dir,
      parent: dir === root ? null : path.dirname(dir),
      folders: names.map((name) => ({ name, path: path.join(dir, name) })),
    })
  })
  return app
}
