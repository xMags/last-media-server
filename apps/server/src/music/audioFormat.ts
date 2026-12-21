import path from 'node:path'
import type { TrackRow } from './catalog.js'

/** The tag reader's codec names, as apps are told them. The first match wins. */
const CODECS: Array<[RegExp, codec: string, lossless: boolean]> = [
  [/^flac$/i, 'flac', true],
  [/^alac$/i, 'alac', true],
  [/^(pcm\b|ieee_float$)/i, 'pcm', true],
  [/^monkey's audio$/i, 'ape', true],
  [/aac/i, 'aac', false],
  [/^mpeg.*layer (3|iii)$/i, 'mp3', false],
  [/^opus$/i, 'opus', false],
  [/^vorbis/i, 'vorbis', false],
]

/**
 * What a song's file holds, for an app that labels its quality ("Lossless").
 * Undefined when the codec isn't one we can name: nothing is claimed then.
 * Bit depth is given for lossless songs only; it means nothing for the rest.
 */
export function audioFormat(t: Pick<TrackRow, 'path' | 'codec' | 'bitDepth' | 'sampleRate' | 'bitrate'>) {
  // A WavPack file is reported as the PCM it unpacks to, and may be a lossy one.
  if (!t.codec || path.extname(t.path).toLowerCase() === '.wv') return undefined
  const found = CODECS.find(([name]) => name.test(t.codec!))
  if (!found) return undefined
  const [, codec, lossless] = found
  return {
    codec,
    lossless,
    bitDepth: lossless ? (t.bitDepth ?? undefined) : undefined,
    sampleRate: t.sampleRate ?? undefined,
    bitrate: t.bitrate ?? undefined,
  }
}
