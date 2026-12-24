import path from 'node:path'
import { Readable } from 'node:stream'
import { type LibraryArea, openLibraryFile } from './libraryFile.js'

export type RangeResult = { start: number; end: number } | 'unsatisfiable' | null

/**
 * Parses a single `bytes=` range against a file of `size` bytes.
 * Returns null for "send the whole file" (no header, or a multi-range we
 * don't support, which RFC 9110 allows answering with the full body).
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, a, b] = m
  if (a === '' && b === '') return null
  if (size === 0) return 'unsatisfiable'
  if (a === '') {
    // Suffix range: the last N bytes.
    const n = Number(b)
    if (n === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - n), end: size - 1 }
  }
  const start = Number(a)
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

const TYPES: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.flv': 'video/x-flv',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.wma': 'audio/x-ms-wma',
  '.srt': 'application/x-subrip; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.ass': 'text/x-ssa; charset=utf-8',
  '.ssa': 'text/x-ssa; charset=utf-8',
  '.lrc': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

export function contentTypeFor(file: string): string {
  return TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
}

const notFound = () =>
  new Response(JSON.stringify({ code: 'not_found', message: 'That file is no longer on the server.' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  })

/**
 * Serves a file with byte-range support (seeking). Streams from disk; the
 * read stream is destroyed if the client goes away.
 *
 * The file is served only if it really lies `within` its library, whatever
 * links lead to it (openLibraryFile).
 *
 * `ifRange` is the client's If-Range: a range is honoured only while the file
 * is unchanged since that date, otherwise the whole file is sent.
 */
export async function serveFile(file: string, req: { method: string; range: string | undefined; ifRange?: string; within: LibraryArea }, extraHeaders: Record<string, string> = {}): Promise<Response> {
  // The type follows the name the library knows, not the target a link points at.
  const type = contentTypeFor(file)
  const opened = await openLibraryFile(file, req.within)
  if (!opened) return notFound()

  const { handle, stats } = opened
  const size = stats.size
  const lastModified = stats.mtime.toUTCString()
  const headers: Record<string, string> = {
    'accept-ranges': 'bytes',
    'content-type': type,
    'last-modified': lastModified,
    'cache-control': 'private, max-age=3600',
    ...extraHeaders,
  }
  const rangeHeader = req.ifRange !== undefined && req.ifRange !== lastModified ? undefined : req.range
  const range = parseRange(rangeHeader, size)
  if (range === 'unsatisfiable') {
    await handle.close()
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
  }
  const start = range?.start ?? 0
  const end = range?.end ?? size - 1
  const length = size === 0 ? 0 : end - start + 1
  headers['content-length'] = String(length)
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`
  const status = range ? 206 : 200
  if (req.method === 'HEAD' || length === 0) {
    await handle.close()
    return new Response(null, { status, headers })
  }
  // The stream owns the handle from here and closes it when done or destroyed.
  const stream = handle.createReadStream({ start, end, highWaterMark: 256 * 1024 })
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers })
}
