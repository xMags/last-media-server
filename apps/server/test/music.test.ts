import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseLrc } from '../src/library/lyrics.js'
import { readTags, tagsFrom, titleFromFile } from '../src/library/music.js'
import type { TagReader } from '../src/library/music.js'
import { parseSourceUrl } from '../src/surfaces/provider.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

type Tags = { title?: string; artist?: string; albumArtist?: string; album?: string; trackNumber?: number; year?: number; genres?: string[]; duration?: number; picture?: boolean; lyrics?: string }

/** Tags by file name, so the test controls exactly what each file "contains". */
function fakeReader(byName: Record<string, Tags>): TagReader {
  return async (file) => {
    const t = byName[path.basename(file)]
    if (!t) return null
    return {
      common: {
        title: t.title, artist: t.artist, albumArtist: t.albumArtist, album: t.album, trackNumber: t.trackNumber, year: t.year, genres: t.genres,
        picture: t.picture ? [{ format: 'image/png', data: new Uint8Array([137, 80, 78, 71]) }] : undefined,
        lyrics: t.lyrics ? [{ text: t.lyrics, syncText: [] }] : undefined,
      },
      format: { duration: t.duration, codec: 'FLAC', bitrate: 900_000, sampleRate: 44_100, bitsPerSample: 16 },
    } as never
  }
}

const TAGS: Record<string, Tags> = {
  '01 - Opening.flac': { title: 'Opening', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 1, year: 2020, genres: ['Ambient'], duration: 201.5 },
  '02 - Undertow.flac': { title: 'Undertow', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 2, year: 2020, genres: ['Ambient'], duration: 185, lyrics: 'plain words\nsecond line' },
  'a.mp3': { title: 'Signal', artist: 'Glass Coast', album: 'Static', trackNumber: 1, genres: ['Ambient'], duration: 60, picture: true },
  'b.mp3': { title: 'Guest Song', artist: 'Someone Else', albumArtist: 'Glass Coast', album: 'Static', trackNumber: 2, duration: 61 },
}

async function setupMusic() {
  const s = makeServer({ tagReader: fakeReader(TAGS) })
  const root = s.deps.env.mediaRoot
  writeFile(root, 'music/Harbour Lights/Tidal/01 - Opening.flac', 4000)
  writeFile(root, 'music/Harbour Lights/Tidal/02 - Undertow.flac', 4000)
  writeFile(root, 'music/Harbour Lights/Tidal/cover.jpg', 30)
  fs.writeFileSync(path.join(root, 'music/Harbour Lights/Tidal/01 - Opening.lrc'), '[ar:Harbour Lights]\n[00:01.50]first line\n[00:04.20][00:09.00]chorus\n')
  writeFile(root, 'music/Glass Coast/Static/a.mp3', 3000)
  writeFile(root, 'music/Glass Coast/Static/b.mp3', 3000)
  writeFile(root, 'music/notes.txt', 10)
  const cookie = await s.claim()
  const lib = await (await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })).json()
  await s.deps.scanner.whenIdle()
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Player', app: 'lmp' }, cookie })).json()
  const get = (p: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    s.request(`/v1${p}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } })
  return { s, root, cookie, lib, key, get }
}

describe('music scan', () => {
  it('builds artists, albums and tracks from tags', async () => {
    const { s, cookie } = await setupMusic()
    const [lib] = await (await s.request('/api/libraries', { cookie })).json()
    expect(lib).toMatchObject({ kind: 'music', files: 4, titles: 2 })
    const overview = await (await s.request('/api/overview', { cookie })).json()
    expect(overview.totals).toMatchObject({ albums: 2, tracks: 4, attention: 0 })
  })

  it('drops a deleted track and the album it leaves empty', async () => {
    const { s, root, cookie, lib, get } = await setupMusic()
    fs.rmSync(path.join(root, 'music/Glass Coast'), { recursive: true })
    expect((await s.request(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: {}, cookie })).status).toBe(202)
    await s.deps.scanner.whenIdle()
    const [after] = await (await s.request('/api/libraries', { cookie })).json()
    expect(after).toMatchObject({ files: 2, titles: 1 })
    expect((await (await get('/search?q=signal')).json()).results).toEqual([])
  })
})

describe('Last Music Player provider', () => {
  it('advertises detail capabilities', async () => {
    const { get } = await setupMusic()
    const res = await (await get('/providers')).json()
    expect(res.capabilities).toEqual(['artist-detail-v1', 'album-detail-v1'])
  })

  it('refuses requests without a valid key', async () => {
    const { s } = await setupMusic()
    expect((await s.request('/v1/search?q=x')).status).toBe(401)
    const res = await s.request('/v1/search?q=x', { headers: { authorization: `Bearer lms_${'x'.repeat(32)}` } })
    expect(res.status).toBe(401)
    expect((await res.json()).code).toBe('unauthorized')
  })

  it('returns tracks the Player accepts: https sourceUrl, no plain-http streamUrl', async () => {
    const { get } = await setupMusic()
    const { results } = await (await get('/search?q=harbour')).json()
    expect(results.map((t: { title: string }) => t.title)).toEqual(['Opening', 'Undertow'])
    const t = results[0]
    expect(t.sourceUrl).toMatch(/^https:\/\/lms\.invalid\/[0-9a-f]{12}\/track\/[0-9A-Za-z]{16}$/)
    expect(t.streamUrl).toBeUndefined()
    expect(t).toMatchObject({ artist: 'Harbour Lights', album: 'Tidal', durationMs: 201500, provider: 'library' })
    expect(t.id).toBe(t.catalogId)
    expect(t.artworkUrl).toMatch(/\/v1\/artwork\/[0-9A-Za-z]{16}$/)
    // Every word must match somewhere.
    expect((await (await get('/search?q=tidal%20undertow')).json()).results.map((x: { title: string }) => x.title)).toEqual(['Undertow'])
  })

  it('resolves a track to a stream address and streams byte ranges', async () => {
    const { s, get, key } = await setupMusic()
    const [t] = (await (await get('/search?q=opening')).json()).results
    const res = await (await get('/resolve', { body: { url: t.sourceUrl } })).json()
    expect(res.results[0].sourceUrl).toBe(t.sourceUrl)
    expect(res.result.audio).toMatchObject({ codec: 'flac', lossless: true, bitDepth: 16 })
    const stream = new URL(res.result.streamUrl)
    expect(stream.pathname).toMatch(/^\/v1\/stream\/t-[0-9A-Za-z]{16}$/)

    // The Player fetches media with ?access_token=, not a header.
    const part = await s.request(`${stream.pathname}?access_token=${key}`, { headers: { range: 'bytes=0-99' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-type')).toBe('audio/flac')
    expect(part.headers.get('content-range')).toBe('bytes 0-99/4000')

    // Its fallback form: an opaque id plus the sourceUrl.
    const fallback = await s.request(`/v1/stream/direct%3Aabc?url=${encodeURIComponent(t.sourceUrl)}&access_token=${key}`)
    expect(fallback.status).toBe(200)
    expect((await s.request(`${stream.pathname}`)).status).toBe(401)
    expect((await get('/resolve', { body: { url: 'https://example.com/song' } })).status).toBe(404)
  })

  it('serves cover files and embedded pictures', async () => {
    const { s, get, key } = await setupMusic()
    const [opening] = (await (await get('/search?q=opening')).json()).results
    const cover = await s.request(`${new URL(opening.artworkUrl).pathname}?access_token=${key}`)
    expect(cover.status).toBe(200)
    expect(cover.headers.get('content-type')).toBe('image/jpeg')
    const [signal] = (await (await get('/search?q=signal')).json()).results
    expect(signal.artworkUrl).toBeTruthy()
  })

  it('reads timed lyrics from .lrc files and plain lyrics from tags', async () => {
    const { get } = await setupMusic()
    const [opening] = (await (await get('/search?q=opening')).json()).results
    const timed = await (await get(`/lyrics?artist=x&title=y&sourceUrl=${encodeURIComponent(opening.sourceUrl)}`)).json()
    expect(timed).toMatchObject({ found: true, trackName: 'Opening' })
    expect(timed.synced).toEqual([{ timeMs: 1500, text: 'first line' }, { timeMs: 4200, text: 'chorus' }, { timeMs: 9000, text: 'chorus' }])
    const plain = await (await get('/lyrics?artist=Harbour%20Lights&title=Undertow')).json()
    expect(plain).toMatchObject({ found: true, plain: 'plain words\nsecond line' })
    expect(plain.synced).toBeUndefined()
    expect(await (await get('/lyrics?artist=Glass%20Coast&title=Signal')).json()).toEqual({ found: false })
  })

  it('answers artist and album detail by id, link or name', async () => {
    const { get } = await setupMusic()
    const [signal] = (await (await get('/search?q=signal')).json()).results
    const byId = await (await get(`/artists/detail?catalogId=${signal.artistCatalogId}`)).json()
    expect(byId.artist.name).toBe('Glass Coast')
    expect(byId.releases.map((r: { name: string }) => r.name)).toEqual(['Static'])
    const byName = await (await get('/artists/detail?name=glass%20coast')).json()
    expect(byName.artist.catalogId).toBe(byId.artist.catalogId)
    const byLink = await (await get(`/artists/detail?sourceUrl=${encodeURIComponent(byId.artist.sourceUrl)}`)).json()
    expect(byLink.artist.name).toBe('Glass Coast')
    // An explicit id that misses is a 404, never a fallback to the name.
    expect((await get('/artists/detail?catalogId=AAAAAAAAAAAAAAAA&name=Glass%20Coast')).status).toBe(404)

    const album = await (await get(`/albums/detail?catalogId=${signal.albumCatalogId}`)).json()
    expect(album.release).toMatchObject({ name: 'Static', artistName: 'Glass Coast', trackCount: 2, releaseType: 'album' })
    // The compilation track keeps its own artist.
    expect(album.tracks.map((t: { title: string; artist: string }) => `${t.title}/${t.artist}`)).toEqual(['Signal/Glass Coast', 'Guest Song/Someone Else'])
  })

  it('imports an album and finds related tracks', async () => {
    const { get } = await setupMusic()
    const [opening] = (await (await get('/search?q=opening')).json()).results
    const album = await (await get(`/albums/detail?catalogId=${opening.albumCatalogId}`)).json()
    const imported = await (await get('/import-album', { body: { url: album.release.sourceUrl } })).json()
    expect(imported.results.map((t: { title: string }) => t.title)).toEqual(['Opening', 'Undertow'])
    const related = await (await get(`/related?sourceUrl=${encodeURIComponent(opening.sourceUrl)}`)).json()
    expect(related.results.length).toBe(3)
    expect(related.results.map((t: { sourceUrl: string }) => t.sourceUrl)).not.toContain(opening.sourceUrl)
  })

  it('shows members only the libraries they may see', async () => {
    const { s, cookie } = await setupMusic()
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [] }, cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: guest.id, label: 'x', app: 'lmp' }, cookie })).json()
    const res = await (await s.request('/v1/search?q=harbour', { headers: { authorization: `Bearer ${key}` } })).json()
    expect(res.results).toEqual([])
  })

  it('only accepts its own source links', () => {
    expect(parseSourceUrl('abcdef012345', 'https://lms.invalid/abcdef012345/track/AAAAAAAAAAAAAAAA')).toEqual({ kind: 'track', id: 'AAAAAAAAAAAAAAAA' })
    expect(parseSourceUrl('abcdef012345', 'https://lms.invalid/999999999999/track/AAAAAAAAAAAAAAAA')).toBeNull()
    expect(parseSourceUrl('abcdef012345', 'https://lms.invalid/abcdef012345/track/../../x')).toBeNull()
  })
})

describe('lyrics and tag helpers', () => {
  it('parses LRC with offsets, tags and repeated stamps', () => {
    const l = parseLrc('\uFEFF[ti:x]\n[offset:+500]\n[00:02.00]a\n[01:00.5]b\nnot timed')
    expect(l.synced).toEqual([{ timeMs: 1500, text: 'a' }, { timeMs: 60000, text: 'b' }])
    expect(l.plain).toBe('a\nb\nnot timed')
    expect(parseLrc('just\nwords').synced).toEqual([])
  })

  it('keeps the answer small for a file made to grow', () => {
    const crafted = `${'[00:01]'.repeat(7000)}${'x'.repeat(50_000)}\n[00:02]more`
    const { synced } = parseLrc(crafted)
    expect(synced).toHaveLength(5000)
    expect(Math.max(...synced.map((line) => line.text.length))).toBe(1000)
  })

  it('fills missing tags from file and folder names', () => {
    const t = tagsFrom(null, path.join('Some Album', '03 - The Song.flac'))
    expect(t).toMatchObject({ title: 'The Song', artist: 'Unknown artist', album: 'Some Album' })
    expect(titleFromFile('1-02. Name.mp3')).toBe('Name')
    expect(titleFromFile('Song.mp3')).toBe('Song')
  })

  const hasFfmpeg = (() => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  })()

  it('reads real tags', { skip: !hasFfmpeg, timeout: 30_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-tags-'))
    const file = path.join(dir, 'x.mp3')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3', '-metadata', 'title=Real Title', '-metadata', 'artist=Real Artist', '-metadata', 'album=Real Album', '-metadata', 'track=4/10', '-metadata', 'date=2019', '-metadata', 'genre=Jazz', file])
    const tags = tagsFrom(await readTags(file), file)
    fs.rmSync(dir, { recursive: true, force: true })
    expect(tags).toMatchObject({ title: 'Real Title', artist: 'Real Artist', album: 'Real Album', trackNo: 4, year: 2019, genre: 'Jazz' })
    expect(tags.durationMs).toBeGreaterThan(2900)
  })
})
