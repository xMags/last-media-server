import fs from 'node:fs/promises'
import path from 'node:path'

/** NAS housekeeping folders and hidden entries that never hold library media. */
const SKIP_DIRS = new Set(['@eadir', '#recycle', '$recycle.bin', 'lost+found', '.trash', '.trashes', 'system volume information'])

/**
 * Yields every regular file under `root`. Symlinked folders are not followed
 * (they can loop or point outside the media root); symlinked files are.
 * Unreadable sub-folders are skipped; an unreadable root throws.
 */
export async function* walkFiles(root: string, signal?: AbortSignal): AsyncGenerator<string> {
  const stack = [root]
  let first = true
  while (stack.length) {
    if (signal?.aborted) return
    const dir = stack.pop()!
    let handle
    try {
      handle = await fs.opendir(dir)
    } catch (err) {
      if (first) throw err
      continue
    }
    first = false
    for await (const entry of handle) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) stack.push(full)
      } else if (entry.isFile()) {
        yield full
      } else if (entry.isSymbolicLink()) {
        const st = await fs.stat(full).catch(() => null)
        if (st?.isFile()) yield full
      }
    }
  }
}
