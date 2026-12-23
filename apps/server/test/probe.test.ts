import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseStreamInfo } from '../src/halo/core/sources/streamInfo.js'
import { audioTrackLabel, createFfprobe, isCurrentProbe, parseFfprobe, qualityLabel } from '../src/library/probe.js'

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('probe', () => {
  it('reads a real file', { skip: !hasFfmpeg, timeout: 30_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-probe-'))
    const file = path.join(dir, 'clip.mkv')
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=24:duration=2',
      '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac',
      '-metadata:s:a:0', 'language=eng', '-shortest', file,
    ])
    const info = await createFfprobe()(file)
    fs.rmSync(dir, { recursive: true, force: true })
    expect(info).toMatchObject({ durationSec: 2, container: 'matroska', video: { codec: 'h264', width: 1920, height: 1080, hdr: false } })
    expect(info?.audio[0]).toMatchObject({ codec: 'aac', lang: 'eng' })
    expect(qualityLabel(info)).toBe('1080p · H264')
  })

  it('returns null for a file it cannot read', async () => {
    expect(await createFfprobe('definitely-not-ffprobe')('/nope')).toBeNull()
    expect(parseFfprobe('not json')).toBeNull()
  })

  it('labels HDR 4K', () => {
    expect(qualityLabel({ durationSec: 1, container: 'mkv', video: { codec: 'hevc', width: 3840, height: 1600, hdr: true }, audio: [], subtitles: [] })).toBe('2160p HDR · HEVC')
  })

  /** ffprobe's answer for a file with this picture and sound. */
  const read = (video: object, ...audio: object[]) =>
    parseFfprobe(JSON.stringify({
      format: { duration: '5400', format_name: 'matroska,webm' },
      streams: [
        { codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, ...video },
        ...audio.map((track) => ({ codec_type: 'audio', ...track })),
      ],
    }))!
  const DOLBY_VISION = { side_data_list: [{ side_data_type: 'DOVI configuration record' }] }

  it.each([
    ['Dolby Vision over HDR10', { pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084', ...DOLBY_VISION }, '2160p Dolby Vision · HEVC 10-bit', 'DV'],
    ['Dolby Vision alone', { pix_fmt: 'yuv420p10le', ...DOLBY_VISION }, '2160p Dolby Vision · HEVC 10-bit', 'DV'],
    ['HDR10', { pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' }, '2160p HDR10 · HEVC 10-bit', 'HDR10'],
    ['HLG', { pix_fmt: 'yuv420p10le', color_transfer: 'arib-std-b67' }, '2160p HLG · HEVC 10-bit', 'HLG'],
    ['a plain picture', { pix_fmt: 'yuv420p', color_transfer: 'bt709' }, '2160p · HEVC', null],
  ])('names %s so that Halo reads it', (_, video, label, badge) => {
    const info = read(video)
    expect(qualityLabel(info)).toBe(label)
    expect(info.video?.hdr).toBe(badge !== null)
    expect(parseStreamInfo({ title: `Film.mkv\n${label}` })).toMatchObject({ quality: '2160p', dynamicRange: badge })
  })

  it.each([
    [{ codec_name: 'eac3', profile: 'Dolby Digital Plus + Dolby Atmos', channels: 6 }, 'ENG DDP Atmos 5.1', 'ATMOS'],
    [{ codec_name: 'truehd', profile: 'Dolby TrueHD + Dolby Atmos', channels: 8 }, 'ENG TrueHD Atmos 7.1', 'ATMOS'],
    [{ codec_name: 'truehd', channels: 6 }, 'ENG TrueHD 5.1', 'TRUEHD'],
    [{ codec_name: 'dts', profile: 'DTS-HD MA', channels: 8 }, 'ENG DTS-HD MA 7.1', 'DTS-HD'],
    [{ codec_name: 'dts', profile: 'DTS', channels: 6 }, 'ENG DTS 5.1', 'DTS'],
    [{ codec_name: 'eac3', channels: 6 }, 'ENG DDP 5.1', 'DDP 5.1'],
    [{ codec_name: 'ac3', channels: 6 }, 'ENG DD 5.1', 'DD 5.1'],
    [{ codec_name: 'aac', profile: 'LC', channels: 2 }, 'ENG AAC 2.0', 'AAC 2.0'],
  ])('names the sound of %o so that Halo reads it', (track, label, badge) => {
    const info = read({}, { ...track, tags: { language: 'eng' } })
    expect(audioTrackLabel(info.audio[0]!)).toBe(label)
    // HD in DTS-HD must not pass for a 720p picture either.
    expect(parseStreamInfo({ title: `Film.mkv\n1080p · H264 · ${label}` })).toMatchObject({ quality: '1080p', audio: badge })
  })

  it('knows which stored results hold less than is read today', () => {
    expect(isCurrentProbe(JSON.stringify(read({})))).toBe(true)
    expect(isCurrentProbe(JSON.stringify({ durationSec: 1, video: null, audio: [], subtitles: [] }))).toBe(false)
    expect(isCurrentProbe(null)).toBe(true)
  })
})
