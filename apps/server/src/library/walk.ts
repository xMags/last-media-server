import fs from 'node:fs/promises'
import path from 'node:path'
import { isBrowsable, isWithin } from './folders.js'

/**
 * Yields every regular file under `root`. Symlinked folders are not followed
 * (they can loop); symlinked files are, when their target lies inside one of
 * the `within` folders.
 * Unreadable sub-folders are skipped and added to `unread` (unless they were
 * simply deleted), so the caller can keep what it knew about them; an
 * unreadable root throws.
 */
export async function* walkFiles(root: string, signal?: AbortSignal, unread?: string[], within: string[] = [root]): AsyncGenerator<string> {
  const stack = [root]
  const withinReal = await Promise.all(within.map((folder) => fs.realpath(folder).catch(() => folder)))
  let first = true
  while (stack.length) {
    if (signal?.aborted) return
    const dir = stack.pop()!
    let handle
    try {
      handle = await fs.opendir(dir)
    } catch (err) {
      if (first) throw err
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unread?.push(dir)
      continue
    }
    first = false
    for await (const entry of handle) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        // The folders the picker hides (system, app data, NAS housekeeping) are never scanned either.
        if (isBrowsable(entry.name)) stack.push(full)
      } else if (entry.isFile()) {
        yield full
      } else if (entry.isSymbolicLink()) {
        // Followed only when it points at a file inside `within` (the library's folders): a link to
        // another library, or to anything else on the system, would show it to people who may not
        // see it. Serving checks this again (media/libraryFile.ts), since a link can be re-pointed
        // after a scan.
        const real = await fs.realpath(full).catch(() => null)
        if (!real || !withinReal.some((folder) => isWithin(folder, real))) continue
        const st = await fs.stat(real).catch(() => null)
        if (st?.isFile()) yield full
      }
    }
  }
}
