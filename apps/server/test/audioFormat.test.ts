import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { alacFormatFrom } from '../src/library/alac.js'
import { readTags, tagsFrom } from '../src/library/music.js'
import { audioFormat } from '../src/music/audioFormat.js'

const track = (codec: string | null, file = 'a.flac') => ({ path: file, codec, bitDepth: 24, sampleRate: 96_000, bitrate: 900_000 })

describe('song formats for apps', () => {
  it.each([
    ['FLAC', 'flac', true],
    ['ALAC', 'alac', true],
    ['PCM', 'pcm', true],
    ['IEEE_FLOAT', 'pcm', true],
    ["Monkey's Audio", 'ape', true],
    ['MPEG-4/AAC', 'aac', false],
    ['MPEG 1 Layer 3', 'mp3', false],
    ['MPEG-1 layer 3', 'mp3', false],
    ['Opus', 'opus', false],
    ['Vorbis I', 'vorbis', false],
  ])('names %s', (stored, codec, lossless) => {
    expect(audioFormat(track(stored))).toEqual({ codec, lossless, bitDepth: lossless ? 24 : undefined, sampleRate: 96_000, bitrate: 900_000 })
  })

  it('claims nothing it does not know', () => {
    expect(audioFormat(track(null))).toBeUndefined()
    expect(audioFormat(track('ADPCM'))).toBeUndefined()
    // WavPack reports the PCM it unpacks to, and can be lossy.
    expect(audioFormat(track('PCM', 'a.wv'))).toBeUndefined()
  })

  it('ignores a broken ALAC configuration', () => {
    expect(alacFormatFrom(Buffer.alloc(0))).toBeNull()
    expect(alacFormatFrom(Buffer.from('\0\0\0\x24alac', 'latin1'))).toBeNull()
  })
})

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.runIf(hasFfmpeg)('song formats from real files', () => {
  let dir: string
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-format-'))
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it.each([
    // The general header of a 24-bit ALAC file says 16, and can't hold 96 kHz.
    ['hires.m4a', 96_000, ['-c:a', 'alac', '-sample_fmt', 's32p'], { codec: 'alac', bitDepth: 24, sampleRate: 96_000 }],
    ['cd.m4a', 44_100, ['-c:a', 'alac', '-sample_fmt', 's16p'], { codec: 'alac', bitDepth: 16, sampleRate: 44_100 }],
    ['hires.flac', 96_000, ['-c:a', 'flac', '-sample_fmt', 's32'], { codec: 'flac', bitDepth: 24, sampleRate: 96_000 }],
    ['lossy.m4a', 44_100, ['-c:a', 'aac'], { codec: 'aac', lossless: false, sampleRate: 44_100 }],
  ])('reads %s', async (name, rate, args, expected) => {
    const file = path.join(dir, name)
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=duration=0.2:sample_rate=${rate}`, ...args, file])
    expect(audioFormat({ path: file, ...tagsFrom(await readTags(file), file) })).toMatchObject(expected)
  })
})
