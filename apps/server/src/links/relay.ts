import { sniffImage } from '../metadata/artwork.js'
import { LinkError, readAnswer } from './http.js'

/**
 * Music and covers of linked services, passed on by this server. An app never
 * learns where they come from or the key they were fetched with, so somebody
 * who loses access here loses the linked music too.
 */

/** What an app's request says about the part of a song it wants. */
export interface MediaRequest {
  method: string
  range?: string
  ifRange?: string
  /** Aborted when the app goes away. */
  signal: AbortSignal
}

const COVER_MAX_BYTES = 10 * 1024 * 1024
const MEDIA_TYPE = /^(?:audio|video)\/[\w.+-]+$|^application\/(?:ogg|octet-stream)$/i
/** Playlists name addresses of their own: an app would go around this server to reach them. */
const PLAYLIST_TYPE = /mpegurl/i
const UNKNOWN_TYPE = 'application/octet-stream'
const DESCRIBING_HEADERS = ['accept-ranges', 'etag', 'last-modified']
/** Wrong once an answer has been unpacked, which fetch does by itself. */
const LENGTH_HEADERS = ['content-length', 'content-range']

/** Headers for the linked service: the part asked for, and the bytes as they are. */
export function songRequestHeaders(request: MediaRequest): Record<string, string> {
  return {
    accept: '*/*',
    'accept-encoding': 'identity',
    ...(request.range && { range: request.range }),
    ...(request.ifRange && { 'if-range': request.ifRange }),
  }
}

/**
 * A linked service's song as this server's own answer, its body flowing through as the app
 * reads it; null when the service doesn't have it.
 */
export async function relaySong(answer: Response): Promise<Response | null> {
  const { status } = answer
  const type = (answer.headers.get('content-type') ?? UNKNOWN_TYPE).split(';')[0]!.trim()
  const isSong = (status === 200 || status === 206) && MEDIA_TYPE.test(type) && !PLAYLIST_TYPE.test(type)
  if (isSong) return new Response(answer.body, { status, headers: { ...songHeaders(answer), 'content-type': type } })

  await answer.body?.cancel()
  if (status === 404) return null
  // The app has to hear that the part it asked for isn't there, to ask for another.
  if (status === 416) return new Response(null, { status, headers: pick(answer.headers, ['content-range']) })
  throw new LinkError(answer.ok ? "The service's answer wasn't a song." : `The service answered with HTTP ${status}.`)
}

/** A linked service's cover, read whole so that only a real picture is passed on; null when the service doesn't have it. */
export async function relayCover(answer: Response): Promise<Response | null> {
  if (!answer.ok) {
    await answer.body?.cancel()
    if (answer.status === 404) return null
    throw new LinkError(`The service answered with HTTP ${answer.status}.`)
  }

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

function songHeaders(answer: Response): Record<string, string> {
  const isUnpacked = (answer.headers.get('content-encoding') ?? 'identity') !== 'identity'
  const kept = isUnpacked ? DESCRIBING_HEADERS : [...DESCRIBING_HEADERS, ...LENGTH_HEADERS]
  return { ...pick(answer.headers, kept), 'x-content-type-options': 'nosniff' }
}

function pick(headers: Headers, names: string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)!]] : [])))
}
