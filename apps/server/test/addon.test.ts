import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseId } from '../src/surfaces/addon.js'
import { setupLibraries } from './fixtures.js'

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

  it('builds links from the address the app used', async () => {
    const { s, key } = await withKey()
    const res = await s.request(`/addon/${key}/stream/movie/tt1111111.json`, { headers: { host: 'media.example.com', 'x-forwarded-proto': 'https' } })
    const { streams } = await res.json()
    expect(streams[0].url).toMatch(/^https:\/\/media\.example\.com\/media\/f\//)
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
