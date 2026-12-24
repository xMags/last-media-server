import { sniffImage } from '../metadata/artwork.js'
import { LinkError, readAnswer } from './http.js'

/**
 * Media of linked services, passed on by this server: music and its covers,
 * and the videos of add-ons the owner has play through it. An app never learns
 * where they come from or the key they were fetched with, so somebody who
 * loses access here loses them too.
 */

/** What an app's request says about the part of a song or video it wants. */
export interface MediaRequest {
  method: string
  range?: string
  ifRange?: string
  /** Aborted when the app goes away. */
  signal: AbortSignal
}

const COVER_MAX_BYTES = 10 * 1024 * 1024
const SUBTITLE_MAX_BYTES = 4 * 1024 * 1024
const MEDIA_TYPE = /^(?:audio|video)\/[\w.+-]+$|^application\/(?:ogg|mp4|x-matroska)$/i
/** What file hosts call a file whose type they don't know. */
const ANY_FILE_TYPE = /^(?:application|binary)\/(?:octet-stream|(?:x-)?(?:force-)?download)$/i
const SUBTITLE_TYPE = /^(?:text\/(?:plain|vtt|srt|x-ssa|x-ass)|application\/x-subrip)(?:;\s*charset=[\w-]+)?$/i
/** Playlists name addresses of their own: an app would go around this server to reach them. */
const PLAYLIST_TYPE = /mpegurl/i
const UNKNOWN_TYPE = 'application/octet-stream'
const DESCRIBING_HEADERS = ['accept-ranges', 'etag', 'last-modified']
/** Wrong once an answer has been unpacked, which fetch does by itself. */
const LENGTH_HEADERS = ['content-length', 'content-range']

/** Headers for the linked service: the part asked for, and the bytes as they are. */
export function mediaRequestHeaders(request: MediaRequest): Record<string, string> {
  return {
    accept: '*/*',
    'accept-encoding': 'identity',
    ...(request.range && { range: request.range }),
    ...(request.ifRange && { 'if-range': request.ifRange }),
  }
}

/**
 * A linked service's song or video as this server's own answer, its body flowing through as
 * the app reads it; null when the service doesn't have it.
 */
export async function relayMedia(answer: Response): Promise<Response | null> {
  const { status } = answer
  const type = playableType(answer.headers.get('content-type'))
  if ((status === 200 || status === 206) && type) {
    return new Response(answer.body, { status, headers: { ...mediaHeaders(answer), 'content-type': type } })
  }

  await answer.body?.cancel()
  if (status === 404) return null
  // The app has to hear that the part it asked for isn't there, to ask for another.
  if (status === 416) return new Response(null, { status, headers: pick(answer.headers, ['content-range']) })
  throw new LinkError(answer.ok ? "The service's answer can't be played." : `The service answered with HTTP ${status}.`)
}

/** A linked add-on's subtitle file; null when the service doesn't have it. */
export async function relaySubtitle(answer: Response): Promise<Response | null> {
  if (!(await isFound(answer))) return null

  const text = await readAnswer(answer, SUBTITLE_MAX_BYTES)
  const type = answer.headers.get('content-type') ?? UNKNOWN_TYPE
  return new Response(new Uint8Array(text), {
    headers: {
      'content-type': SUBTITLE_TYPE.test(type) ? type : UNKNOWN_TYPE,
      'content-length': String(text.byteLength),
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    },
  })
}

/** A linked service's cover, read whole so that only a real picture is passed on; null when the service doesn't have it. */
export async function relayCover(answer: Response): Promise<Response | null> {
  if (!(await isFound(answer))) return null

  const picture = await readAnswer(answer, COVER_MAX_BYTES)
  const type = sniffImage(picture)
  if (!type) throw new LinkError("The service's answer wasn't a picture.")
  return new Response(new Uint8Array(picture), {
    headers: {
      'content-type': type,
      'content-length': String(picture.byteLength),
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    },
  })
}

/** The type to pass a song or video on as; null for anything an app can't play from here. */
function playableType(header: string | null): string | null {
  const type = (header ?? UNKNOWN_TYPE).split(';')[0]!.trim()
  if (ANY_FILE_TYPE.test(type)) return UNKNOWN_TYPE
  return MEDIA_TYPE.test(type) && !PLAYLIST_TYPE.test(type) ? type : null
}

/** False when the service doesn't have what was asked for; any other failure is thrown. */
async function isFound(answer: Response): Promise<boolean> {
  if (answer.ok) return true
  await answer.body?.cancel()
  if (answer.status === 404) return false
  throw new LinkError(`The service answered with HTTP ${answer.status}.`)
}

function mediaHeaders(answer: Response): Record<string, string> {
  const isUnpacked = (answer.headers.get('content-encoding') ?? 'identity') !== 'identity'
  const kept = isUnpacked ? DESCRIBING_HEADERS : [...DESCRIBING_HEADERS, ...LENGTH_HEADERS]
  return { ...pick(answer.headers, kept), 'x-content-type-options': 'nosniff' }
}

function pick(headers: Headers, names: string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)!]] : [])))
}
