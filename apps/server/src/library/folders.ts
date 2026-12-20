import fs from 'node:fs/promises'
import path from 'node:path'
import { ApiError } from '../http/errors.js'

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

export async function listSubfolders(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('@') && !e.name.startsWith('#'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
}
