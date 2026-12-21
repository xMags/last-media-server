import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/log.js'
import { createFfmpegStillMaker, type StillMaker, type StillSource, stillTime, VideoStills } from '../src/media/stills.js'
import { setupLibraries } from './fixtures.js'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9])

/** A stand-in for ffmpeg that writes a tiny JPEG to both outputs and records its calls. */
function fakeMaker(opts: { failAt?: (at: number) => boolean } = {}) {
  const calls: Array<{ input: string; at: number }> = []
  const maker: StillMaker = async (input, at, out) => {
    calls.push({ input, at })
    await new Promise((r) => setTimeout(r, 5))
    if (opts.failAt?.(at)) return false
    fs.writeFileSync(out.poster, JPEG)
    fs.writeFileSync(out.wide, JPEG)
    return true
  }
  return { maker, calls }
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-stills-'))
  dirs.push(d)
  return d
}
const src = (id: string, extra: Partial<StillSource> = {}): StillSource => ({ publicId: id, path: `/media/${id}.mp4`, size: 100, mtimeMs: 1, durationSec: 300, ...extra })

describe('stillTime', () => {
  it('looks a fifth of the way in, at 10 s when the length is unknown, and at the start of tiny clips', () => {
    expect(stillTime(300)).toBe(60)
    expect(stillTime(4)).toBe(0.8)
    expect(stillTime(null)).toBe(10)
    expect(stillTime(1)).toBe(0)
  })
})

describe('VideoStills', () => {
  it('makes both pictures once, even when asked twice at the same time', async () => {
    const { maker, calls } = fakeMaker()
    const stills = new VideoStills(tempDir(), silentLogger, maker)
    const [a, b] = await Promise.all([stills.get(src('a'), 'poster'), stills.get(src('a'), 'wide')])
    expect(a?.size).toBe(JPEG.length)
    expect(b?.size).toBe(JPEG.length)
    expect(calls).toEqual([{ input: '/media/a.mp4', at: 60 }])
    await stills.get(src('a'), 'poster')
    expect(calls).toHaveLength(1)
  })

  it('makes new pictures when the file changes', async () => {
    const { maker, calls } = fakeMaker()
    const stills = new VideoStills(tempDir(), silentLogger, maker)
    await stills.get(src('a'), 'poster')
    await stills.get(src('a', { mtimeMs: 2 }), 'poster')
    expect(calls).toHaveLength(2)
  })

  it('tries the start when the chosen time gives nothing, and remembers a failure for a while', async () => {
    let clock = 0
    const { maker, calls } = fakeMaker({ failAt: (at) => at > 0 })
    const stills = new VideoStills(tempDir(), silentLogger, maker, () => clock)
    expect(await stills.get(src('a'), 'poster')).not.toBeNull()
    expect(calls.map((c) => c.at)).toEqual([60, 0])

    const broken = fakeMaker({ failAt: () => true })
    const none = new VideoStills(tempDir(), silentLogger, broken.maker, () => clock)
    expect(await none.get(src('b'), 'poster')).toBeNull()
    expect(await none.get(src('b'), 'poster')).toBeNull()
    expect(broken.calls).toHaveLength(2) // one attempt at 60 s and one at the start
    clock += 2 * 60 * 60 * 1000
    await none.get(src('b'), 'poster')
    expect(broken.calls).toHaveLength(4)
  })

  it('keeps no half-written or non-JPEG files', async () => {
    const dir = tempDir()
    const stills = new VideoStills(dir, silentLogger, async (_i, _a, out) => {
      fs.writeFileSync(out.poster, 'not a picture')
      fs.writeFileSync(out.wide, JPEG)
      return true
    })
    expect(await stills.get(src('a'), 'poster')).toBeNull()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('runs at most two at a time', async () => {
    let running = 0
    let most = 0
    const stills = new VideoStills(tempDir(), silentLogger, async (_i, _a, out) => {
      most = Math.max(most, ++running)
      await new Promise((r) => setTimeout(r, 10))
      running--
      fs.writeFileSync(out.poster, JPEG)
      fs.writeFileSync(out.wide, JPEG)
      return true
    })
    await stills.warm(['a', 'b', 'c', 'd', 'e'].map((id) => src(id)))
    expect(most).toBe(2)
    expect(stills.local(src('e'), 'wide')).not.toBeNull()
  })

  it('prunes pictures of files no longer in use', async () => {
    const dir = tempDir()
    const { maker } = fakeMaker()
    const stills = new VideoStills(dir, silentLogger, maker)
    await stills.warm([src('a'), src('b')])
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'x')
    expect(stills.prune([src('a')])).toBe(2)
    expect(stills.local(src('a'), 'poster')).not.toBeNull()
    expect(stills.local(src('b'), 'poster')).toBeNull()
    expect(fs.existsSync(path.join(dir, 'unrelated.txt'))).toBe(true)
  })
})

describe('Halo add-on pictures from the video', () => {
  async function withKey() {
    const fake = fakeMaker()
    const ctx = await setupLibraries({ stillMaker: fake.maker })
    const { s, cookie } = ctx
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie })).json()
    return { ...ctx, key, fake, get: (p: string) => s.request(`/addon/${key}${p}`) }
  }

  it('gives titles without catalogue art a poster and background from their own video', async () => {
    const { s, get, movies, fake } = await withKey()
    const { metas } = await (await get(`/catalog/movie/lib-${movies.id}.json`)).json()
    const own = metas.find((m: { name: string }) => m.name === 'untitled 04')
    const matched = metas.find((m: { id: string }) => m.id === 'tt1111111')
    expect(own.poster).toMatch(/\/art\/[0-9A-Za-z]{16}\/frame\.jpg$/)
    expect(matched.poster).toMatch(/\/poster\.jpg$/)

    const res = await s.request(new URL(own.poster).pathname)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(JPEG)

    const { meta } = await (await get(`/meta/movie/${own.id}.json`)).json()
    expect(meta.background).toMatch(/\/frame-wide\.jpg$/)
    expect((await s.request(new URL(meta.background).pathname)).status).toBe(200)
    // The scan already made them in the background; the requests reused them.
    expect(fake.calls.some((c) => c.input.endsWith('untitled_04.mp4'))).toBe(true)
  })

  it('answers 404 when the video gives no picture', async () => {
    const ctx = await setupLibraries({ stillMaker: async () => false })
    const [owner] = await (await ctx.s.request('/api/users', { cookie: ctx.cookie })).json()
    const { key } = await (await ctx.s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie: ctx.cookie })).json()
    const { metas } = await (await ctx.s.request(`/addon/${key}/catalog/movie/lib-${ctx.movies.id}.json`)).json()
    const own = metas.find((m: { name: string }) => m.name === 'untitled 04')
    expect((await ctx.s.request(new URL(own.poster).pathname)).status).toBe(404)
  })
})

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.runIf(hasFfmpeg())('ffmpeg still maker', () => {
  it('makes a 600x900 poster and a wide frame from a real video', async () => {
    const dir = tempDir()
    const clip = path.join(dir, 'clip.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=25', '-pix_fmt', 'yuv420p', clip])
    const stills = new VideoStills(path.join(dir, 'stills'), silentLogger, createFfmpegStillMaker(silentLogger))
    const s = { publicId: 'x', path: clip, size: fs.statSync(clip).size, mtimeMs: 1, durationSec: 3 }
    const poster = await stills.get(s, 'poster')
    const wide = stills.local(s, 'wide')
    expect(poster).not.toBeNull()
    expect(wide).not.toBeNull()
    const size = (f: string) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f]).toString().trim()
    expect(size(poster!.file)).toBe('600,900')
    expect(size(wide!.file)).toBe('640,360')
  }, 30_000)
})
