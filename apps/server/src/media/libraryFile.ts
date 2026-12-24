import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { libraryFolders } from '../db/schema.js'

/** Where the files of one library may really be: in its own folders, and never outside the media root. */
export interface LibraryArea {
  mediaRoot: string
  folders: string[]
}

export interface OpenedFile {
  handle: fs.FileHandle
  stats: Stats
  /** Where the file really is, with links followed. */
  realPath: string
}

export function libraryArea(db: Db, mediaRoot: string, libraryId: number): LibraryArea {
  const rows = db.select({ path: libraryFolders.path }).from(libraryFolders).where(eq(libraryFolders.libraryId, libraryId)).all()
  return { mediaRoot, folders: rows.map((row) => row.path) }
}

/**
 * Opens a file of a library for reading, or returns null when it isn't there or really lies
 * somewhere else. The caller closes the handle.
 *
 * A link checked at scan time can be re-pointed later (at another library, or at /config), so
 * this is checked on every read: the path is resolved through any links, opened, and on Linux
 * the opened file's own path is read back from the kernel and checked again, so a folder
 * swapped for a link between the two steps can't slip another file in.
 */
export async function openLibraryFile(file: string, area: LibraryArea): Promise<OpenedFile | null> {
  const [mediaRoot, folders, realPath] = await Promise.all([
    realPathOf(area.mediaRoot),
    Promise.all(area.folders.map(realPathOf)),
    realPathOf(file),
  ])
  const isAllowed = (target: string) => isInside(mediaRoot, target) && folders.some((folder) => isInside(folder, target))
  if (realPath === null || !isAllowed(realPath)) return null

  const handle = await fs.open(realPath, 'r').catch(() => null)
  if (!handle) return null
  try {
    const actual = await openedPath(handle)
    const stats = await handle.stat()
    if (stats.isFile() && (actual === null || isAllowed(actual))) return { handle, stats, realPath }
  } catch {
    // Gone or unreadable: the same as not being there.
  }
  await handle.close()
  return null
}

/** The start of a library's text file, up to `maxBytes`; null when it can't be opened or read. */
export async function readLibraryText(file: string, area: LibraryArea, maxBytes: number): Promise<string | null> {
  const opened = await openLibraryFile(file, area)
  if (!opened) return null
  try {
    const { buffer, bytesRead } = await opened.handle.read(Buffer.alloc(maxBytes), 0, maxBytes, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return null
  } finally {
    await opened.handle.close()
  }
}

function realPathOf(target: string): Promise<string | null> {
  return fs.realpath(target).catch(() => null)
}

/** The opened file's real location, from the kernel, where the platform offers it (Linux, as in the container). */
async function openedPath(handle: fs.FileHandle): Promise<string | null> {
  if (process.platform !== 'linux') return null
  return fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null)
}

function isInside(folder: string | null, target: string): boolean {
  if (folder === null) return false
  const relative = path.relative(folder, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}
