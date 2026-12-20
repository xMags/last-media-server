import { execFile } from 'node:child_process'

export interface ProbeInfo {
  durationSec: number | null
  container: string | null
  video: { codec: string; width: number; height: number; hdr: boolean } | null
  audio: Array<{ codec: string; lang: string | null; channels: number | null }>
  subtitles: Array<{ codec: string; lang: string | null }>
}

export type Prober = (file: string) => Promise<ProbeInfo | null>

interface FfprobeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  color_transfer?: string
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
    durationSec: Number.isFinite(duration) ? Math.round(duration) : null,
    container: data.format?.format_name?.split(',')[0] ?? null,
    video:
      v && v.codec_name
        ? {
            codec: v.codec_name,
            width: v.width ?? 0,
            height: v.height ?? 0,
            hdr: v.color_transfer === 'smpte2084' || v.color_transfer === 'arib-std-b67',
          }
        : null,
    audio: streams
      .filter((s) => s.codec_type === 'audio')
      .map((s) => ({ codec: s.codec_name ?? 'unknown', lang: s.tags?.language ?? null, channels: s.channels ?? null })),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({ codec: s.codec_name ?? 'unknown', lang: s.tags?.language ?? null })),
  }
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

/** "2160p HDR · HEVC" style label for stream lists. */
export function qualityLabel(p: ProbeInfo | null): string | null {
  if (!p?.video) return null
  const h = p.video.height
  const w = p.video.width
  const res = w >= 3200 || h >= 2000 ? '2160p' : w >= 1800 || h >= 1000 ? '1080p' : w >= 1200 || h >= 700 ? '720p' : `${h}p`
  return `${res}${p.video.hdr ? ' HDR' : ''} · ${p.video.codec.toUpperCase()}`
}
