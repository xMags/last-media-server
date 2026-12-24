export interface SyncedLine {
  timeMs: number
  text: string
}

export interface Lyrics {
  plain: string
  synced: SyncedLine[]
}

const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
/**
 * A line is repeated for each of its time stamps, so a small file could grow into an answer
 * of hundreds of megabytes. No real song comes near these.
 */
const MAX_SYNCED_LINES = 5000
const MAX_SYNCED_LINE_LENGTH = 1000
const TAG = /^\[(ar|ti|al|au|by|re|ve|length|offset|la|#):?[^\]]*\]$/i

/**
 * Reads LRC text. Lines may carry several time stamps (`[00:12.30][01:40.00]text`).
 * `[offset:+500]` shifts every stamp; positive means earlier, as in the format.
 * Text with no stamps at all comes back as plain lyrics only. Timed lines past
 * the limits are left out.
 */
export function parseLrc(text: string): Lyrics {
  const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]/im.exec(text)
  const offset = offsetMatch ? Number(offsetMatch[1]) : 0
  const synced: SyncedLine[] = []
  const plainLines: string[] = []
  let sawStamp = false

  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    STAMP.lastIndex = 0
    const stamps: number[] = []
    let rest = line
    let m: RegExpExecArray | null
    while ((m = STAMP.exec(line)) && m.index === line.length - rest.length) {
      const frac = m[3] ?? '0'
      const ms = Number(m[1]) * 60_000 + Number(m[2]) * 1000 + Number(frac.padEnd(3, '0').slice(0, 3))
      stamps.push(Math.max(0, ms - offset))
      rest = line.slice(m.index + m[0].length)
    }
    if (stamps.length) {
      sawStamp = true
      const words = rest.trim()
      const text = words.slice(0, MAX_SYNCED_LINE_LENGTH)
      for (const timeMs of stamps.slice(0, MAX_SYNCED_LINES - synced.length)) synced.push({ timeMs, text })
      if (words) plainLines.push(words)
      continue
    }
    if (TAG.test(line)) continue
    plainLines.push(line)
  }

  synced.sort((a, b) => a.timeMs - b.timeMs)
  return { plain: plainLines.join('\n'), synced: sawStamp ? synced : [] }
}
