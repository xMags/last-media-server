import fs from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { mediaFiles, subtitles, titles } from '../src/db/schema.js'
import { linkToken } from '../src/media/signing.js'
import type { MetaDetail, MetadataProvider } from '../src/metadata/provider.js'
import { makeServer } from './helpers.js'

const CATALOGUE: MetaDetail[] = [
  { imdbId: 'tt1111111', type: 'movie', name: 'The Long Harbour', year: 2019, poster: 'https://img/p1', overview: 'A film.', background: null, genres: ['Drama'], releaseInfo: '2019', episodes: [] },
  { imdbId: 'tt3333333', type: 'movie', name: 'Untitled Project', year: 2020, poster: null, overview: null, background: null, genres: [], releaseInfo: '2020', episodes: [] },
  {
    imdbId: 'tt2222222', type: 'show', name: 'Northbound', year: 2021, poster: null, overview: null, background: null, genres: [], releaseInfo: '2021–',
    episodes: [6, 7].map((e) => ({ season: 2, episode: e, name: `Ep ${e}`, overview: null, thumbnail: null, released: null })),
  },
  { imdbId: 'tt4444444', type: 'show', name: 'Glass Coast', year: 2023, poster: null, overview: null, background: null, genres: [], releaseInfo: '2023', episodes: [] },
]

const fakeMetadata: MetadataProvider = {
  search: async (type, q) =>
    CATALOGUE.filter((m) => m.type === type && m.name.toLowerCase().includes(q.toLowerCase())).map(({ imdbId, type: t, name, year, poster }) => ({ imdbId, type: t, name, year, poster })),
  get: async (type, id) => CATALOGUE.find((m) => m.type === type && m.imdbId === id) ?? null,
}

function writeFile(root: string, rel: string, bytes = 1000): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, Buffer.alloc(bytes, rel.length % 251))
  return full
}

async function setup() {
  const s = makeServer({ metadata: fakeMetadata })
  const root = s.deps.env.mediaRoot
  writeFile(root, 'movies/The Long Harbour (2019)/The Long Harbour (2019).mkv', 5000)
  writeFile(root, 'movies/The Long Harbour (2019)/The Long Harbour (2019).en.srt', 50)
  writeFile(root, 'movies/untitled_04.mp4')
  writeFile(root, 'movies/.hidden/skip.mkv')
  writeFile(root, 'tv/Northbound/Season 02/Northbound.S02E06E07.mkv')
  writeFile(root, 'tv/Glass Coast/Specials/ep-x.mkv')
  const cookie = await s.claim()
  const movies = await (await s.request('/api/libraries', { body: { name: 'Films', kind: 'movies', folders: ['movies'] }, cookie })).json()
  const shows = await (await s.request('/api/libraries', { body: { name: 'TV Shows', kind: 'shows', folders: [path.join(root, 'tv')] }, cookie })).json()
  await s.deps.scanner.whenIdle()
  return { s, root, cookie, movies, shows }
}

describe('library scan', () => {
  it('finds, matches and reports files', async () => {
    const { s, cookie } = await setup()
    const libs = await (await s.request('/api/libraries', { cookie })).json()
    expect(libs.map((l: { name: string; files: number }) => [l.name, l.files])).toEqual([['Films', 2], ['TV Shows', 2]])

    const film = s.deps.db.select().from(titles).where(eq(titles.imdbId, 'tt1111111')).get()
    expect(film).toMatchObject({ name: 'The Long Harbour', year: 2019, poster: 'https://img/p1' })

    const attention = await (await s.request('/api/attention', { cookie })).json()
    const problems = Object.fromEntries(attention.map((a: { path: string; problem: string }) => [path.basename(a.path), a.problem]))
    expect(problems).toEqual({ 'untitled_04.mp4': 'No match found', 'ep-x.mkv': 'Episode number missing' })

    const multi = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('S02E06E07.mkv'))
    expect(multi).toMatchObject({ season: 2, episode: 6, episodeEnd: 7, status: 'matched' })

    const subs = s.deps.db.select().from(subtitles).all()
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({ lang: 'eng', format: 'srt' })

    const overview = await (await s.request('/api/overview', { cookie })).json()
    expect(overview.totals).toMatchObject({ films: 2, shows: 2, episodes: 1, attention: 2 })
  })

  it('removes deleted files on rescan, but keeps everything when a folder goes missing', async () => {
    const { s, root, cookie, movies } = await setup()
    fs.rmSync(path.join(root, 'movies/untitled_04.mp4'))
    s.deps.scanner.enqueue(1)
    await s.deps.scanner.whenIdle()
    let lib = (await (await s.request('/api/libraries', { cookie })).json())[0]
    expect(lib.files).toBe(1)

    fs.rmSync(path.join(root, 'movies'), { recursive: true })
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    lib = (await (await s.request('/api/libraries', { cookie })).json())[0]
    expect(lib.files).toBe(1)
    expect(lib.lastScanError).toMatch(/Folder missing/)
  })

  it('fixes a match by hand and keeps it on rescan', async () => {
    const { s, cookie, movies } = await setup()
    const attention = await (await s.request('/api/attention', { cookie })).json()
    const untitled = attention.find((a: { path: string }) => a.path.endsWith('untitled_04.mp4'))
    expect((await s.request(`/api/attention/${untitled.id}/match`, { body: { imdbId: 'tt3333333' }, cookie })).status).toBe(204)
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    const after = await (await s.request('/api/attention', { cookie })).json()
    expect(after.map((a: { path: string }) => path.basename(a.path))).toEqual(['ep-x.mkv'])
    expect(s.deps.db.select().from(titles).where(eq(titles.imdbId, 'tt3333333')).get()?.name).toBe('Untitled Project')
  })

  it('fixes a missing episode number', async () => {
    const { s, cookie } = await setup()
    const [ep] = (await (await s.request('/api/attention', { cookie })).json()).filter((a: { path: string }) => a.path.endsWith('ep-x.mkv'))
    const res = await s.request(`/api/attention/${ep.id}/match`, { body: { imdbId: 'tt4444444', season: 0, episode: 3 }, cookie })
    expect(res.status).toBe(204)
    const row = s.deps.db.select().from(mediaFiles).where(eq(mediaFiles.publicId, ep.id)).get()
    expect(row).toMatchObject({ season: 0, episode: 3, episodeEnd: 3, status: 'matched' })
  })

  it('refuses folders outside the media root', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const res = await s.request('/api/libraries', { body: { name: 'Bad', kind: 'movies', folders: ['..'] }, cookie })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('outside_media')
  })

  it('browses folders inside the media root', async () => {
    const { s, cookie } = await setup()
    const res = await (await s.request('/api/browse', { cookie })).json()
    expect(res.folders.map((f: { name: string }) => f.name)).toEqual(['movies', 'tv'])
    expect(res.parent).toBeNull()
  })
})

describe('signed media links', () => {
  it('streams byte ranges for a valid key, and stops when the key is revoked', async () => {
    const { s, cookie } = await setup()
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const key = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'TV', app: 'halo' }, cookie })).json()
    const file = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('Harbour (2019).mkv'))!
    const url = `/media/f/${file.publicId}/${linkToken(s.deps.secret, 'f', file.publicId, key.id)}/film.mkv`

    const full = await s.request(url)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-length')).toBe('5000')
    expect(full.headers.get('accept-ranges')).toBe('bytes')

    const part = await s.request(url, { headers: { range: 'bytes=10-19' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 10-19/5000')
    expect((await part.arrayBuffer()).byteLength).toBe(10)

    expect((await s.request(url, { headers: { range: 'bytes=-100' } })).headers.get('content-range')).toBe('bytes 4900-4999/5000')
    expect((await s.request(url, { headers: { range: 'bytes=9000-' } })).status).toBe(416)
    expect((await s.request(url, { method: 'HEAD' })).status).toBe(200)

    expect((await s.request(`/media/f/${file.publicId}/${key.id}.${'A'.repeat(32)}/film.mkv`)).status).toBe(403)

    await s.request(`/api/keys/${key.id}`, { method: 'DELETE', cookie })
    expect((await s.request(url)).status).toBe(403)
  })

  it('refuses members without access to the library', async () => {
    const { s, cookie, shows } = await setup()
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [shows.id] }, cookie })).json()
    const key = await (await s.request('/api/keys', { body: { userId: guest.id, label: 'x', app: 'any' }, cookie })).json()
    const film = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('Harbour (2019).mkv'))!
    const ep = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('S02E06E07.mkv'))!
    const link = (f: typeof film) => `/media/f/${f.publicId}/${linkToken(s.deps.secret, 'f', f.publicId, key.id)}/x.mkv`
    expect((await s.request(link(film))).status).toBe(403)
    expect((await s.request(link(ep))).status).toBe(200)
  })
})
