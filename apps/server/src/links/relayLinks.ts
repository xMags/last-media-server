import { openText, sealText } from '../auth/crypto.js'
import { sha256Hex } from '../auth/tokens.js'

/**
 * Addresses on this server that stand in for a linked add-on's own, for add-ons the owner has
 * play through it. What they lead to, often with the owner's personal key in it, is sealed
 * inside, so an app can play the address but not read it. Each names the access key it was
 * made for, and stops working with that key.
 */

const RELAY_LINK_PURPOSE = 'relay-link'
/** Longer ones would make an address that proxies in front of this server refuse. */
const MAX_TARGET_LENGTH = 8000
const PLAYLIST_NAME = /\.(?:m3u8?|mpd)$/i
const VIDEO_NAME = /\.(?:mkv|mp4|m4v|webm|avi|mov|ts|m2ts|mpg|mpeg|wmv|flv|ogv)$/i
const SUBTITLE_NAME = /\.(?:srt|vtt|ass|ssa|sub)$/i
/** Set by this server or the connection itself, never by an add-on. */
const OWN_HEADERS = /^(?:host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*|range|if-range|accept-encoding)$/
const HEADER_NAME = /^[\w-]{1,64}$/
const MAX_HEADERS = 20

export interface RelayTarget {
  kind: 'video' | 'subtitle'
  url: string
  /** What the add-on says a player has to send along. */
  headers: Record<string, string>
  linkPublicId: string
  keyPublicId: string
}

/** Who the addresses are for, and where this server is for them. */
export interface RelayViewer {
  secret: Buffer
  origin: string
  linkPublicId: string
  keyPublicId: string
}

export function openRelayLink(secret: Buffer, sealed: string): RelayTarget | null {
  const text = openText(secret, RELAY_LINK_PURPOSE, sealed)
  return text === null ? null : (JSON.parse(text) as RelayTarget)
}

/** An add-on's answer with every stream and subtitle in it leading through this server. */
export function relayAnswer(answer: unknown, viewer: RelayViewer): unknown {
  if (!isRecord(answer)) return answer
  return {
    ...answer,
    ...(Array.isArray(answer.streams) && { streams: relayStreams(answer.streams, viewer) }),
    ...(Array.isArray(answer.subtitles) && { subtitles: relaySubtitles(answer.subtitles, viewer) }),
    ...(isRecord(answer.meta) && { meta: withoutEmbeddedStreams(answer.meta) }),
  }
}

/** Streams that lead through this server. Playlists are left out: they name addresses of their own. */
export function relayStreams(streams: unknown[], viewer: RelayViewer): unknown[] {
  return streams.flatMap((stream) => {
    if (!isRecord(stream) || !isWebAddress(stream.url)) return []
    const name = fileName(stream.url)
    if (PLAYLIST_NAME.test(name) || stream.url.length > MAX_TARGET_LENGTH) return []

    const { proxyHeaders, ...hints } = isRecord(stream.behaviorHints) ? stream.behaviorHints : {}
    // Apps read the quality from the file's name, which the new address no longer has.
    const filename = hints.filename ?? (VIDEO_NAME.test(name) ? name : undefined)
    const url = relayLink({ kind: 'video', url: stream.url, headers: requestHeaders(proxyHeaders) }, viewer, `video${VIDEO_NAME.exec(String(filename ?? ''))?.[0] ?? ''}`)
    const subtitles = Array.isArray(stream.subtitles) ? { subtitles: relaySubtitles(stream.subtitles, viewer) } : {}
    return [{ ...stream, url, ...subtitles, behaviorHints: { ...hints, ...(filename !== undefined && { filename }) } }]
  })
}

export function relaySubtitles(subtitles: unknown[], viewer: RelayViewer): unknown[] {
  return subtitles.flatMap((subtitle) => {
    if (!isRecord(subtitle) || !isWebAddress(subtitle.url) || subtitle.url.length > MAX_TARGET_LENGTH) return []
    const url = relayLink({ kind: 'subtitle', url: subtitle.url, headers: {} }, viewer, `subtitle${SUBTITLE_NAME.exec(fileName(subtitle.url))?.[0] ?? '.srt'}`)
    // Some add-ons use the address as the id too.
    const id = String(subtitle.id).includes('://') ? sha256Hex(String(subtitle.id)).slice(0, 16) : subtitle.id
    return [{ ...subtitle, id, url }]
  })
}

/** Details without the streams some add-ons put in them; apps then ask for those, and get them relayed. */
export function withoutEmbeddedStreams(meta: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(meta.videos)) return meta
  const videos = meta.videos.map((video) => {
    if (!isRecord(video)) return video
    const { streams: _streams, ...rest } = video
    return rest
  })
  return { ...meta, videos }
}

function relayLink(target: Pick<RelayTarget, 'kind' | 'url' | 'headers'>, viewer: RelayViewer, name: string): string {
  const { secret, origin, linkPublicId, keyPublicId } = viewer
  const sealed = sealText(secret, RELAY_LINK_PURPOSE, JSON.stringify({ ...target, linkPublicId, keyPublicId } satisfies RelayTarget))
  return `${origin}/media/x/${sealed}/${name}`
}

function requestHeaders(proxyHeaders: unknown): Record<string, string> {
  const wanted = isRecord(proxyHeaders) && isRecord(proxyHeaders.request) ? proxyHeaders.request : {}
  const kept = Object.entries(wanted).flatMap(([name, value]) => {
    const lower = name.toLowerCase()
    const isUsable = HEADER_NAME.test(lower) && !OWN_HEADERS.test(lower) && typeof value === 'string' && value.length <= 2000
    return isUsable ? [[lower, value] as const] : []
  })
  return Object.fromEntries(kept.slice(0, MAX_HEADERS))
}

function fileName(url: string): string {
  const last = URL.parse(url)?.pathname.split('/').pop() ?? ''
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

function isWebAddress(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
