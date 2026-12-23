import { execFile } from 'node:child_process'

/** Raised when more is read from a file, so the next scan reads files saved before that again. */
const PROBE_VERSION = 2

export type DynamicRange = 'Dolby Vision' | 'HDR10' | 'HLG'

export interface VideoTrack {
  codec: string
  width: number
  height: number
  hdr: boolean
  /** Absent on files read before version 2, as is `bitDepth`. */
  dynamicRange?: DynamicRange | null
  bitDepth?: number | null
}

export interface AudioTrack {
  codec: string
  lang: string | null
  channels: number | null
  /** ffprobe's name for the exact format, such as `DTS-HD MA`. Absent on files read before version 2. */
  profile?: string | null
}

export interface ProbeInfo {
  /** The PROBE_VERSION that read the file. */
  version?: number
  durationSec: number | null
  container: string | null
  video: VideoTrack | null
  audio: AudioTrack[]
  subtitles: Array<{ codec: string; lang: string | null }>
}

export type Prober = (file: string) => Promise<ProbeInfo | null>

interface FfprobeStream {
  codec_type?: string
  codec_name?: string
  profile?: string
  width?: number
  height?: number
  pix_fmt?: string
  color_transfer?: string
  side_data_list?: Array<{ side_data_type?: string }>
  channels?: number
  tags?: { language?: string }
  disposition?: { attached_pic?: number }
}

/** Parses ffprobe's JSON. Exported for tests. */
export function parseFfprobe(json: string): ProbeInfo | null {
  let data: { format?: { duration?: string; format_name?: string }; streams?: FfprobeStream[] }
  try {
    data = JSON.parse(json)
  } catch {
    return null
  }
  const streams = data.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const duration = Number(data.format?.duration)
  return {
    version: PROBE_VERSION,
    durationSec: Number.isFinite(duration) ? Math.round(duration) : null,
    container: data.format?.format_name?.split(',')[0] ?? null,
    video: v ? videoTrack(v) : null,
    audio: streams
      .filter((s) => s.codec_type === 'audio')
      .map((s) => ({
        codec: s.codec_name ?? 'unknown',
        lang: s.tags?.language ?? null,
        channels: s.channels ?? null,
        profile: s.profile ?? null,
      })),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({ codec: s.codec_name ?? 'unknown', lang: s.tags?.language ?? null })),
  }
}

function videoTrack(stream: FfprobeStream): VideoTrack | null {
  if (!stream.codec_name) return null
  const range = dynamicRange(stream)
  return {
    codec: stream.codec_name,
    width: stream.width ?? 0,
    height: stream.height ?? 0,
    hdr: range !== null,
    dynamicRange: range,
    bitDepth: bitDepth(stream.pix_fmt),
  }
}

function dynamicRange(stream: FfprobeStream): DynamicRange | null {
  // First: most Dolby Vision files carry HDR10 as well, for screens without it.
  const isDolbyVision = stream.side_data_list?.some((d) => d.side_data_type === 'DOVI configuration record')
  if (isDolbyVision) return 'Dolby Vision'
  if (stream.color_transfer === 'smpte2084') return 'HDR10'
  if (stream.color_transfer === 'arib-std-b67') return 'HLG'
  return null
}

/** Bits per colour from a pixel format: `yuv420p10le` is 10, a plain `yuv420p` is 8. */
function bitDepth(pixelFormat: string | undefined): number | null {
  if (!pixelFormat) return null
  const deep = /(10|12)(?:le|be)$/.exec(pixelFormat)
  return deep ? Number(deep[1]) : 8
}

/** Whether a stored result holds all that is read today. A file that could not be read (null) is not tried again. */
export function isCurrentProbe(stored: string | null): boolean {
  return stored === null || (JSON.parse(stored) as ProbeInfo).version === PROBE_VERSION
}

/**
 * Runs ffprobe with a timeout. A file ffprobe can't read still gets served;
 * it just has no quality details. Missing ffprobe (plain local dev) is the same.
 */
export function createFfprobe(binary = 'ffprobe', timeoutMs = 30_000): Prober {
  return (file) =>
    new Promise((resolve) => {
      execFile(
        binary,
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
        { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout) => resolve(err ? null : parseFfprobe(stdout)),
      )
    })
}

/** "2160p Dolby Vision · HEVC 10-bit" style label for stream lists. Halo reads its badges out of these words. */
export function qualityLabel(p: ProbeInfo | null): string | null {
  const picture = pictureLabel(p)
  if (!p?.video || !picture) return null
  const { codec, bitDepth: depth } = p.video
  return `${picture} · ${codec.toUpperCase()}${depth && depth > 8 ? ` ${depth}-bit` : ''}`
}

/** The picture alone: "1080p", "2160p HDR10". */
export function pictureLabel(p: ProbeInfo | null): string | null {
  if (!p?.video) return null
  const { width: w, height: h, hdr, dynamicRange: range } = p.video
  const res = w >= 3200 || h >= 2000 ? '2160p' : w >= 1800 || h >= 1000 ? '1080p' : w >= 1200 || h >= 700 ? '720p' : `${h}p`
  const rangeName = range ?? (hdr ? 'HDR' : null)
  return rangeName ? `${res} ${rangeName}` : res
}

/** Names release titles use, where they differ from ffprobe's. */
const AUDIO_NAMES: Record<string, string> = { eac3: 'DDP', ac3: 'DD', truehd: 'TrueHD' }
const CHANNEL_LAYOUTS: Record<number, string> = { 1: '1.0', 2: '2.0', 6: '5.1', 7: '6.1', 8: '7.1' }

/** "ENG DDP Atmos 5.1" style label for one audio track. */
export function audioTrackLabel({ codec, lang, channels, profile }: AudioTrack): string {
  const layout = channels ? (CHANNEL_LAYOUTS[channels] ?? `${channels}ch`) : null
  return [lang?.toUpperCase(), audioFormat(codec, profile ?? null), layout].filter(Boolean).join(' ')
}

function audioFormat(codec: string, profile: string | null): string {
  // DTS profiles are full names already: `DTS-HD MA`, `DTS-HD MA + DTS:X`.
  if (codec === 'dts' && profile?.startsWith('DTS')) return profile
  const name = AUDIO_NAMES[codec] ?? codec.toUpperCase()
  return profile?.includes('Atmos') ? `${name} Atmos` : name
}
