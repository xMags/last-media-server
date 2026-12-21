import { type FileHandle, open } from 'node:fs/promises'

/**
 * The bit depth and sample rate of an ALAC song in an MP4 file, from ALAC's
 * own configuration. The general audio header beside it, which the tag
 * reader uses, often says 16-bit whatever the song is, and has no room for a
 * rate above 65535 Hz.
 */
export interface AlacFormat {
  bitDepth: number
  sampleRate: number
}

/** Far above a real sample description, which is a few hundred bytes. */
const MAX_STSD = 1024 * 1024
/** Boxes looked at per level, so a broken file can't keep us reading. */
const MAX_BOXES = 10_000

type Box = { type: string; start: number; end: number }

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await file.read(buffer, 0, length, position)
  return bytesRead === length ? buffer : null
}

/** The boxes directly inside [from, to): where each one's contents start and end. */
async function boxesIn(file: FileHandle, from: number, to: number): Promise<Box[]> {
  const boxes: Box[] = []
  let at = from
  while (at + 8 <= to && boxes.length < MAX_BOXES) {
    const header = await readAt(file, at, 8)
    if (!header) break
    let size = header.readUInt32BE(0)
    let headerSize = 8
    if (size === 1) {
      const large = await readAt(file, at + 8, 8)
      if (!large) break
      size = Number(large.readBigUInt64BE(0))
      headerSize = 16
    } else if (size === 0) {
      size = to - at
    }
    if (size < headerSize || at + size > to) break
    boxes.push({ type: header.toString('latin1', 4, 8), start: at + headerSize, end: at + size })
    at += size
  }
  return boxes
}

/** Finds the ALAC configuration in a sample description box's contents. */
export function alacFormatFrom(stsd: Buffer): AlacFormat | null {
  // A song's entry and the configuration inside it are both named "alac"; the
  // configuration is 36 bytes: size, name, version, then ALAC's 24 bytes.
  for (let at = stsd.indexOf('alac', 0, 'latin1'); at >= 4; at = stsd.indexOf('alac', at + 4, 'latin1')) {
    if (stsd.readUInt32BE(at - 4) !== 36 || at + 32 > stsd.length) continue
    const bitDepth = stsd.readUInt8(at + 13)
    const sampleRate = stsd.readUInt32BE(at + 28)
    if ([16, 20, 24, 32].includes(bitDepth) && sampleRate > 0 && sampleRate <= 768_000) return { bitDepth, sampleRate }
  }
  return null
}

/** Null when the file can't be read or holds no ALAC configuration. */
export async function readAlacFormat(path: string): Promise<AlacFormat | null> {
  let file: FileHandle | undefined
  try {
    file = await open(path, 'r')
    let level: Box[] = [{ type: '', start: 0, end: (await file.stat()).size }]
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']) {
      const inside: Box[] = []
      for (const box of level) inside.push(...(await boxesIn(file, box.start, box.end)).filter((b) => b.type === type))
      level = inside
    }
    for (const { start, end } of level) {
      if (end - start > MAX_STSD) continue
      const stsd = await readAt(file, start, end - start)
      const format = stsd && alacFormatFrom(stsd)
      if (format) return format
    }
    return null
  } catch {
    return null
  } finally {
    await file?.close()
  }
}
