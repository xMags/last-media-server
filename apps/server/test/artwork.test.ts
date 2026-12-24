import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ArtworkCache, sniffImage } from '../src/metadata/artwork.js'
import type { MetaDetail, MetadataProvider } from '../src/metadata/provider.js'
import { silentLogger } from '../src/log.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])

const CAT: MetaDetail[] = [
  { imdbId: 'tt7000001', type: 'movie', name: 'Paper Lanterns', year: 2018, poster: 'https://img.test/p.png', background: 'https://img.test/b.jpg', overview: null, genres: [], releaseInfo: '2018', episodes: [] },
  {
    imdbId: 'tt7000002', type: 'show', name: 'Low Tide', year: 2020, poster: 'https://img.test/broken', background: null, overview: null, genres: [], releaseInfo: '2020',
    episodes: [{ season: 1, episode: 1, name: 'Pilot', overview: null, thumbnail: 'https://img.test/s1e1.jpg', released: null }],
  },
]
const meta: MetadataProvider = {
  search: async (type, q) => CAT.filter((m) => m.type === type && m.name.toLowerCase().includes(q.toLowerCase())).map(({ imdbId, type: t, name, year, poster }) => ({ imdbId, type: t, name, year, poster })),
  get: async (type, id) => CAT.find((m) => m.type === type && m.imdbId === id) ?? null,
}

function imageHost() {
  const calls: string[] = []
  const fetchImpl = (async (input: URL | string) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('.png')) return new Response(PNG)
    if (url.endsWith('.jpg')) return new Response(JPEG)
    if (url.endsWith('/broken')) return new Response('<html>not a picture</html>', { headers: { 'content-type': 'image/png' } })
    return new Response(null, { status: 404 })
  }) as typeof fetch
  return { calls, fetchImpl }
}

async function setup() {
  const host = imageHost()
  const s = makeServer({ metadata: meta, fetch: host.fetchImpl })
  const root = s.deps.env.mediaRoot
  writeFile(root, 'films/Paper Lanterns (2018).mkv', 2000)
  writeFile(root, 'tv/Low Tide/Season 01/Low Tide S01E01.mkv', 2000)
  const cookie = await s.claim()
  const films = await (await s.request('/api/libraries', { body: { name: 'Films', kind: 'movies', folders: ['films'] }, cookie })).json()
  await s.request('/api/libraries', { body: { name: 'TV', kind: 'shows', folders: ['tv'] }, cookie })
  await s.deps.scanner.whenIdle()
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'TV', app: 'halo' }, cookie })).json()
  return { s, key, films, cookie, host, artDir: path.join(s.deps.env.configDir, 'artwork') }
}

/** Waits for background saving after a scan. */
async function settle(dir: string, count: number) {
  for (let i = 0; i < 50; i++) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).filter((n) => !n.includes('.part-')).length >= count) return
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('artwork for Halo', () => {
  it('hands Halo addresses on this server, and saves posters and backgrounds after a scan', async () => {
    const { s, key, films, artDir } = await setup()
    const { metas } = await (await s.request(`/addon/${key}/catalog/movie/lib-${films.id}.json`)).json()
    expect(metas[0].poster).toMatch(/^http:\/\/lms\.test\/addon\/[0-9A-Za-z]{16}\.[\w-]{32}\/art\/[0-9A-Za-z]{16}\/poster\.jpg$/)
    const { meta: detail } = await (await s.request(`/addon/${key}/meta/movie/tt7000001.json`)).json()
    expect(detail.background).toMatch(/\/art\/[0-9A-Za-z]{16}\/background\.jpg$/)
    await settle(artDir, 2)
    expect(fs.readdirSync(artDir)).toHaveLength(2)
  })

  it('signs picture addresses for one title, instead of putting the key in them', async () => {
    const { s, key, films, cookie } = await setup()
    const { metas } = await (await s.request(`/addon/${key}/catalog/movie/lib-${films.id}.json`)).json()
    expect(JSON.stringify(metas)).not.toContain(key)

    const poster = new URL(metas[0].poster).pathname
    const [, , token, , titleId] = poster.split('/')
    expect((await s.request(poster)).status).toBe(200)
    // Addresses an app saved before they were signed still work.
    expect((await s.request(poster.replace(token!, key))).status).toBe(200)
    expect((await s.request(poster.replace(titleId!, '0000000000000000'))).status).toBe(401)
    // The signature opens pictures and nothing else.
    expect((await s.request(`/addon/${token}/manifest.json`)).status).toBe(401)

    const [saved] = await (await s.request('/api/keys', { cookie })).json()
    await s.request(`/api/keys/${saved.id}`, { method: 'DELETE', cookie })
    expect((await s.request(poster)).status).toBe(401)
  })

  it('serves the saved picture with its real type, without asking the catalogue again', async () => {
    const { s, key, films, artDir, host } = await setup()
    await settle(artDir, 2)
    const { metas } = await (await s.request(`/addon/${key}/catalog/movie/lib-${films.id}.json`)).json()
    host.calls.length = 0
    const res = await s.request(new URL(metas[0].poster).pathname)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('private, max-age=604800')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG)
    expect(host.calls).toEqual([])
  })

  it('saves episode stills when first asked for', async () => {
    const { s, key, host } = await setup()
    const { meta: show } = await (await s.request(`/addon/${key}/meta/series/tt7000002.json`)).json()
    const still = new URL(show.videos[0].thumbnail).pathname
    expect(still).toMatch(/\/art\/[0-9A-Za-z]{16}\/s1e1\.jpg$/)
    host.calls.length = 0
    expect((await s.request(still)).headers.get('content-type')).toBe('image/jpeg')
    expect((await s.request(still)).status).toBe(200)
    expect(host.calls).toEqual(['https://img.test/s1e1.jpg'])
  })

  it("sends the app to the catalogue when the picture can't be saved", async () => {
    const { s, key } = await setup()
    const { meta: show } = await (await s.request(`/addon/${key}/meta/series/tt7000002.json`)).json()
    const res = await s.request(new URL(show.poster).pathname)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://img.test/broken')
  })

  it('needs a valid key and a library the key may see', async () => {
    const { s, key, films, cookie } = await setup()
    const { metas } = await (await s.request(`/addon/${key}/catalog/movie/lib-${films.id}.json`)).json()
    const poster = new URL(metas[0].poster).pathname
    const token = poster.split('/')[2]!
    expect((await s.request(poster.replace(token, `lms_${'x'.repeat(32)}`))).status).toBe(401)
    expect((await s.request(poster.replace(token, `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`))).status).toBe(401)
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [] }, cookie })).json()
    const other = (await (await s.request('/api/keys', { body: { userId: guest.id, label: 'x', app: 'halo' }, cookie })).json()).key
    expect((await s.request(poster.replace(token, other))).status).toBe(404)
    expect((await s.request(poster.replace('poster.jpg', '..%2F..%2Fsecret.key'))).status).toBe(404)
  })
})

describe('artwork cache', () => {
  it('keeps only real images, shares one download, and prunes unused files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-art-'))
    let downloads = 0
    const cache = new ArtworkCache(dir, silentLogger, (async (u: string | URL) => {
      downloads++
      return String(u).endsWith('/a') ? new Response(PNG) : new Response('nope')
    }) as typeof fetch)
    const [one, two] = await Promise.all([cache.get('https://x.test/a'), cache.get('https://x.test/a')])
    expect(one?.type).toBe('image/png')
    expect(two?.file).toBe(one?.file)
    expect(downloads).toBe(1)
    expect(await cache.get('https://x.test/text')).toBeNull()
    // A failure isn't retried straight away.
    expect(await cache.get('https://x.test/text')).toBeNull()
    expect(downloads).toBe(2)
    expect(await cache.get('file:///etc/passwd')).toBeNull()
    expect(cache.prune([])).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('recognises image types by their first bytes', () => {
    expect(sniffImage(PNG)).toBe('image/png')
    expect(sniffImage(JPEG)).toBe('image/jpeg')
    expect(sniffImage(new TextEncoder().encode('RIFF....WEBPVP8 '))).toBe('image/webp')
    expect(sniffImage(new TextEncoder().encode('<svg onload=x>'))).toBeNull()
  })
})
