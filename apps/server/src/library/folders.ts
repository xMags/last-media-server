import fs from 'node:fs/promises'
import path from 'node:path'
import { ApiError } from '../http/errors.js'
import { isVideoSize } from './parse.js'

/**
 * Resolves `input` (absolute, or relative to the media root) to a real folder
 * inside the media root. Symlinks and `..` are resolved first, so a folder
 * can't point outside what the owner mounted.
 */
export async function resolveMediaFolder(mediaRoot: string, input: string): Promise<string> {
  const rootReal = await fs.realpath(mediaRoot).catch(() => {
    throw new ApiError(400, 'no_media_root', `The media folder ${mediaRoot} isn't mounted.`)
  })
  const candidate = path.isAbsolute(input) ? input : path.join(rootReal, input)
  const real = await fs.realpath(candidate).catch(() => {
    throw new ApiError(400, 'folder_missing', `${input} doesn't exist.`)
  })
  const rel = path.relative(rootReal, real)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ApiError(400, 'outside_media', `Folders must be inside ${mediaRoot}.`)
  }
  const st = await fs.stat(real)
  if (!st.isDirectory()) throw new ApiError(400, 'not_a_folder', `${input} isn't a folder.`)
  return real
}

/**
 * System and app folders that never hold a library, hidden from the folder
 * picker so a whole mounted drive stays easy to browse. Lower case.
 */
const SYSTEM_DIRS = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'appdata', 'perflogs', 'recovery',
  'system volume information', 'documents and settings', 'config.msi', 'msocache', 'node_modules', 'lost+found',
  // Recycle bins, snapshots and thumbnail stores of Windows and NAS systems (Synology, QNAP, others).
  '$recycle.bin', '$windows.~bt', '$windows.~ws', '$sysreset', '$winreagent', '$getcurrent',
  '@eadir', '@recycle', '@recently-snapshot', '@sharebin', '@tmp', '@__thumb', '@snapshots', '@appstore', '@docker',
  '#recycle', '#snapshot', '#archive', '~snapshot', '~recycle',
])

/**
 * Whether the picker shows, and scans enter, this folder: not hidden (a dot
 * name), not a system folder, not NAS housekeeping. Exact names only, so real
 * folders such as "$uicideboy$" or "#1 Record" are kept.
 */
export function isBrowsable(name: string): boolean {
  if (name.startsWith('.')) return false
  return !SYSTEM_DIRS.has(name.toLowerCase())
}

export async function listSubfolders(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isDirectory() && isBrowsable(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
}

export interface FolderSummary {
  videos: number
  audio: number
  /** Videos named like episodes (S01E02, 1x02), which suggests a TV library. */
  episodes: number
  bytes: number
  /** False when counting stopped early (a very large folder); the numbers are then a lower bound. */
  complete: boolean
}

const EPISODE_NAME = /\bs\d{1,2}[\s._-]?e\d{1,3}|\b\d{1,2}x\d{2,3}\b/i
/** Entries looked at per folder before counting stops, so a huge share can't stall the picker. */
const SUMMARY_ENTRIES = 4000

/**
 * Counts the media under a folder (its sub-folders too), for the picker.
 * Stops after a fixed number of entries or at the deadline; symlinked
 * folders are not followed.
 */
export async function summarizeFolder(dir: string, deadline: number, videoExt: Set<string>, audioExt: Set<string>): Promise<FolderSummary> {
  const out: FolderSummary = { videos: 0, audio: 0, episodes: 0, bytes: 0, complete: true }
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    if (seen >= SUMMARY_ENTRIES || Date.now() > deadline) {
      out.complete = false
      break
    }
    const current = stack.pop()!
    let handle
    try {
      handle = await fs.opendir(current)
    } catch {
      continue
    }
    for await (const entry of handle) {
      if (++seen >= SUMMARY_ENTRIES || Date.now() > deadline) {
        out.complete = false
        break
      }
      if (entry.isDirectory()) {
        if (isBrowsable(entry.name)) stack.push(path.join(current, entry.name))
        continue
      }
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      const ext = path.extname(entry.name).toLowerCase()
      const isVideo = videoExt.has(ext)
      if (!isVideo && !audioExt.has(ext)) continue
      const st = await fs.stat(path.join(current, entry.name)).catch(() => null)
      if (!st) continue
      if (isVideo && !isVideoSize(ext, st.size)) continue
      out.bytes += st.size
      if (isVideo) {
        out.videos++
        if (EPISODE_NAME.test(entry.name)) out.episodes++
      } else out.audio++
    }
    // Breaking out of `for await` closes the handle; a finished loop closes it too.
  }
  return out
}

/** True when `inner` is `outer` or a folder inside it. */
export function isWithin(outer: string, inner: string): boolean {
  const rel = path.relative(outer, inner)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
