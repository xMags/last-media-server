import { like } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseId } from '../src/surfaces/addon.js'
import { mediaFiles } from '../src/db/schema.js'
import { parseFfprobe } from '../src/library/probe.js'
import { setupLibraries, writeFile } from './fixtures.js'

/**
 * Shapes Halo reads, mirrored from Halo's packages/core/src/addon/types.ts
 * (Manifest, MetaPreview, MetaDetail, Stream, Subtitle). Required there means
 * required here.
 */
const Manifest = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  resources: z.array(z.union([z.string(), z.object({ name: z.string(), types: z.array(z.string()), idPrefixes: z.array(z.string()).optional() })])),
  types: z.array(z.string()),
  catalogs: z.array(z.object({ type: z.string(), id: z.string(), name: z.string().optional(), extra: z.array(z.object({ name: z.string() })).optional() })),
})
const MetaPreview = z.object({ id: z.string(), type: z.string(), name: z.string() })
const MetaVideo = z.object({ id: z.string(), season: z.number().optional(), episode: z.number().optional() })
const Subtitle = z.object({ id: z.string(), url: z.string().url(), lang: z.string() })
const Stream = z.object({
  url: z.string().regex(/^https?:\/\//),
  name: z.string().optional(),
  title: z.string().optional(),
  subtitles: z.array(Subtitle).optional(),
  behaviorHints: z.object({ filename: z.string().optional(), videoSize: z.number().optional(), bingeGroup: z.string().optional() }).optional(),
})

async function withKey() {
  const ctx = await setupLibraries()
  const { s, cookie } = ctx
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie })).json()
  const get = (p: string) => s.request(`/addon/${key}${p}`)
  return { ...ctx, key, get }
}

describe('Halo add-on', () => {
  it('serves a manifest with one catalog per video library', async () => {
    const { get } = await withKey()
    const res = await get('/manifest.json')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const m = Manifest.parse(await res.json())
    expect(m.catalogs.map((c) => [c.type, c.name])).toEqual([['movie', 'Films'], ['series', 'TV Shows']])
    expect(m.id).toMatch(/^org\.lastmediaserver\.[0-9a-f]{12}$/)
  })

  it('refuses unknown or revoked keys', async () => {
    const { s, get, cookie } = await withKey()
    expect((await s.request('/addon/lms_' + 'x'.repeat(32) + '/manifest.json')).status).toBe(401)
    const [k] = await (await s.request('/api/keys', { cookie })).json()
    await s.request(`/api/keys/${k.id}`, { method: 'DELETE', cookie })
    expect((await get('/manifest.json')).status).toBe(401)
  })

  it('lists titles with catalogue ids, and supports search and paging', async () => {
    const { get, movies } = await withKey()
    const all = z.object({ metas: z.array(MetaPreview) }).parse(await (await get(`/catalog/movie/lib-${movies.id}.json`)).json())
    expect(all.metas.map((m) => m.id).sort()).toEqual(expect.arrayContaining(['tt1111111']))
    expect(all.metas.find((m) => m.name === 'untitled 04')?.id).toMatch(/^lms:[0-9A-Za-z]{16}$/)

    const found = await (await get(`/catalog/movie/lib-${movies.id}/search=harbour.json`)).json()
    expect(found.metas.map((m: { name: string }) => m.name)).toEqual(['The Long Harbour'])
    const page2 = await (await get(`/catalog/movie/lib-${movies.id}/skip=100.json`)).json()
    expect(page2.metas).toEqual([])
    const genre = await (await get(`/catalog/movie/lib-${movies.id}/genre=Drama.json`)).json()
    expect(genre.metas.map((m: { id: string }) => m.id)).toEqual(['tt1111111'])
  })

  it('describes a series with only the episodes on disk', async () => {
    const { get } = await withKey()
    const res = await (await get('/meta/series/tt2222222.json')).json()
    MetaPreview.parse(res.meta)
    const videos = z.array(MetaVideo).parse(res.meta.videos)
    expect(videos.map((v) => v.id)).toEqual(['tt2222222:2:6', 'tt2222222:2:7'])
    expect(res.meta.videos[0].title).toBe('Ep 6')
  })

  it('returns playable streams with subtitles for films and episodes', async () => {
    const { s, get } = await withKey()
    const film = z.object({ streams: z.array(Stream) }).parse(await (await get('/stream/movie/tt1111111.json')).json())
    expect(film.streams).toHaveLength(1)
    const stream = film.streams[0]!
    expect(stream.behaviorHints?.videoSize).toBe(5000)
    expect(stream.subtitles?.[0]?.lang).toBe('eng')

    const path = new URL(stream.url).pathname
    const media = await s.request(path, { headers: { range: 'bytes=0-9' } })
    expect(media.status).toBe(206)
    const sub = await s.request(new URL(stream.subtitles![0]!.url).pathname)
    expect(sub.status).toBe(200)

    // Both episodes of the double-episode file point at it.
    for (const ep of ['tt2222222:2:6', 'tt2222222:2:7']) {
      const r = await (await get(`/stream/series/${ep}.json`)).json()
      expect(r.streams).toHaveLength(1)
    }
    expect((await (await get('/stream/series/tt2222222:2:8.json')).json()).streams).toEqual([])
    expect((await (await get('/stream/movie/tt9999999.json')).json()).streams).toEqual([])
  })

  it('gives runtimes from the files and marks own files as starting at once', async () => {
    const probe = (durationSec: number) => ({ durationSec, container: 'matroska', video: { codec: 'h264', width: 1920, height: 1080, hdr: false }, audio: [], subtitles: [] })
    const prober = async (file: string) => (file.includes('Northbound') ? probe(5400) : file.includes('Harbour') ? probe(5820) : null)
    const ctx = await setupLibraries({ prober })
    const [owner] = await (await ctx.s.request('/api/users', { cookie: ctx.cookie })).json()
    const { key } = await (await ctx.s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie: ctx.cookie })).json()
    const get = async (p: string) => (await ctx.s.request(`/addon/${key}${p}`)).json()

    expect((await get('/meta/movie/tt1111111.json')).meta.runtime).toBe('97 min')
    // One file holds episodes 6 and 7: each gets half its length.
    const show = (await get('/meta/series/tt2222222.json')).meta
    expect(show.videos.map((v: { runtime?: string }) => v.runtime)).toEqual(['45 min', '45 min'])
    const unprobed = (await get(`/catalog/movie/lib-${ctx.movies.id}.json`)).metas.find((m: { name: string }) => m.name === 'untitled 04')
    expect((await get(`/meta/movie/${unprobed.id}.json`)).meta.runtime).toBeUndefined()

    // Halo's rule for a source that plays without a download first: the word "instant".
    const { streams } = await get('/stream/movie/tt1111111.json')
    expect(streams[0].name).toMatch(/\binstant\b/i)
    expect(streams[0].name).toContain('1080p')
  })

  it('names forced subtitles in words, after the full ones, so apps never pick them for the language', async () => {
    const { s, root, cookie, movies, get } = await withKey()
    writeFile(root, 'movies/The Long Harbour (2019)/The Long Harbour (2019).de.forced.srt', 40)
    writeFile(root, 'movies/The Long Harbour (2019)/The Long Harbour (2019).de.srt', 50)
    writeFile(root, 'movies/The Long Harbour (2019)/The Long Harbour (2019).forced.srt', 40)
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()

    const languages = (list: Array<{ lang: string }>) => list.map((x) => x.lang)
    const fromStream = (await (await get('/stream/movie/tt1111111.json')).json()).streams[0].subtitles
    expect(languages(fromStream).slice(0, 2).sort()).toEqual(['eng', 'ger'])
    expect(languages(fromStream).slice(2).sort()).toEqual(['Forced', 'German (forced)'])
    const asked = (await (await get('/subtitles/movie/tt1111111.json')).json()).subtitles
    expect(languages(asked)).toEqual(languages(fromStream))
  })

  it('brings a show with a new episode back to the front of its row', async () => {
    let time = new Date('2026-01-01T00:00:00Z').getTime()
    const ctx = await setupLibraries({ now: () => new Date((time += 1000)) })
    const { s, root, cookie, shows } = ctx
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie })).json()
    const row = async () => (await (await s.request(`/addon/${key}/catalog/series/lib-${shows.id}.json`)).json()).metas.map((m: { name: string }) => m.name)
    const add = async (file: string) => {
      writeFile(root, file)
      await s.request(`/api/libraries/${shows.id}/scan`, { method: 'POST', body: {}, cookie })
      await s.deps.scanner.whenIdle()
    }

    await add('tv/Northbound/Season 02/Northbound.S02E08.mkv')
    expect((await row())[0]).toBe('Northbound')
    await add('tv/Glass Coast/Season 01/Glass.Coast.S01E01.mkv')
    expect((await row())[0]).toBe('Glass Coast')
    await add('tv/Northbound/Season 02/Northbound.S02E09.mkv')
    expect((await row())[0]).toBe('Northbound')
  })

  it('reads a file again that an older version stored with less detail, keeping a match made by hand', async () => {
    const picture = { codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' }
    let reads = 0
    const prober = async () => {
      reads++
      return parseFfprobe(JSON.stringify({ format: { duration: '60' }, streams: [picture] }))
    }
    const { s, cookie, movies } = await setupLibraries({ prober })
    const db = s.deps.db
    const older = { durationSec: 60, container: null, video: { codec: 'hevc', width: 3840, height: 2160, hdr: true }, audio: [], subtitles: [] }
    const film = like(mediaFiles.path, '%Long Harbour%')
    db.update(mediaFiles).set({ probe: JSON.stringify(older), manual: true }).where(film).run()
    const scan = async () => {
      reads = 0
      await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
      await s.deps.scanner.whenIdle()
      return reads
    }

    expect(await scan()).toBe(1)
    const stored = db.select().from(mediaFiles).where(film).get()!
    expect(JSON.parse(stored.probe!).video.dynamicRange).toBe('HDR10')
    expect(stored.manual).toBe(true)
    // Once is enough.
    expect(await scan()).toBe(0)
  })

  it('builds links from the address the app used, trusting proxy headers only behind a proxy', async () => {
    const { s, key, cookie } = await withKey()
    const ask = async () => (await (await s.request(`/addon/${key}/stream/movie/tt1111111.json`, { headers: { host: 'media.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.test' } })).json()).streams[0].url
    expect(await ask()).toMatch(/^http:\/\/media\.example\.com\/media\/f\//)
    await s.request('/api/outside/mode', { method: 'PUT', body: { mode: 'proxy' }, cookie })
    // The owner's proxy sets these headers; now they count.
    expect(await ask()).toMatch(/^https:\/\/evil\.test\/media\/f\//)
    // But not from a client that connected directly from the internet.
    const direct = await s.request(`/addon/${key}/stream/movie/tt1111111.json`, { peer: '203.0.113.9', headers: { host: 'media.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.test' } })
    expect((await direct.json()).streams[0].url).toMatch(/^http:\/\/media\.example\.com\/media\/f\//)
  })

  it('hides libraries a member may not see', async () => {
    const { s, cookie, shows } = await setupLibraries()
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [shows.id] }, cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: guest.id, label: 'TV', app: 'halo' }, cookie })).json()
    const m = await (await s.request(`/addon/${key}/manifest.json`)).json()
    expect(m.catalogs.map((c: { name: string }) => c.name)).toEqual(['TV Shows'])
    expect((await (await s.request(`/addon/${key}/stream/movie/tt1111111.json`)).json()).streams).toEqual([])
  })
})

describe('parseId', () => {
  it.each([
    ['tt1234567', { imdbId: 'tt1234567', publicId: null, season: null, episode: null }],
    ['tt1234567:2:5', { imdbId: 'tt1234567', publicId: null, season: 2, episode: 5 }],
    ['lms:abcdefghijklmnop:1:1', { imdbId: null, publicId: 'abcdefghijklmnop', season: 1, episode: 1 }],
  ])('%s', (raw, expected) => expect(parseId(raw)).toEqual(expected))

  it.each(['', 'tt1', 'lms:short', 'tt1234567:1', 'tt1234567:a:b', '../etc'])('rejects %s', (raw) => expect(parseId(raw)).toBeNull())
})
