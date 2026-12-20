import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFfprobe, parseFfprobe, qualityLabel } from '../src/library/probe.js'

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
})
