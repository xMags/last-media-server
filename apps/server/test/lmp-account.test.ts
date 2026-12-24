import path from 'node:path'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { users } from '../src/db/schema.js'
import type { TagReader } from '../src/library/music.js'
import { streamToken } from '../src/lmp/streamLinks.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

/** Last Music Player signed in with this server: lmp/account.ts. */

const TAGS: Record<string, { title: string; artist: string; album: string; trackNumber: number; genres?: string[] }> = {
  '01.flac': { title: 'Opening', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 1, genres: ['Ambient'] },
  '02.flac': { title: 'Undertow', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 2, genres: ['Ambient'] },
  'a.mp3': { title: 'Signal', artist: 'Glass Coast', album: 'Static', trackNumber: 1 },
}

const reader: TagReader = async (file) => {
  const t = TAGS[path.basename(file)]
  if (!t) return null
  return { common: { ...t }, format: { duration: 200, codec: 'FLAC', bitrate: 900_000, sampleRate: 44_100, bitsPerSample: 16 } } as never
}

type Init = { method?: string; body?: unknown; headers?: Record<string, string> }

async function setup(now: () => Date = () => new Date()) {
  const s = makeServer({ tagReader: reader, now })
  const root = s.deps.env.mediaRoot
  writeFile(root, 'music/Harbour Lights/Tidal/01.flac', 4000)
  writeFile(root, 'music/Harbour Lights/Tidal/02.flac', 4000)
  writeFile(root, 'music/Harbour Lights/Tidal/cover.jpg', 30)
  writeFile(root, 'music/Glass Coast/Static/a.mp3', 3000)
  const cookie = await s.claim()
  await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })
  await s.deps.scanner.whenIdle()
  const signIn = async (name = 'Dev', password = 'correct horse') => s.request('/v1/auth/password', { body: { name, password } })
  const res = await signIn()
  const { access_token: key } = await res.json()
  const as = (bearer: string) => (p: string, init: Init = {}) => s.request(`/v1${p}`, { ...init, headers: { authorization: `Bearer ${bearer}`, ...init.headers } })
  const call = as(key)
  const library = async (get = call) => (await get('/music/library')).json()
  return { s, cookie, key, call, as, signIn, library }
}

describe('Last Music Player account API', () => {
  it('describes this server and how to sign in', async () => {
    const { s } = await setup()
    const res = await s.request('/v1/server')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      signIn: { browser: { authorizePath: '/oidc/auth', tokenPath: '/oidc/token', clientId: 'last-music-player', sessionPath: '/v1/sign-in/key' }, password: true },
      features: ['catalog', 'search', 'lyrics', 'related'],
    })
    expect(typeof body.name).toBe('string')
  })

  it('answers at its own /music address with the same limits and headers', async () => {
    const { s, key } = await setup()
    const described = await s.request('/music/v1/server')
    expect(described.status).toBe(200)
    expect(await described.json()).toEqual(await (await s.request('/v1/server')).json())
    expect(described.headers.get('content-security-policy')).toContain('sandbox')

    const signedIn = await s.request('/music/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })
    expect(signedIn.status).toBe(201)
    expect((await s.request('/music/v1/auth/password', { body: { name: 'Dev', password: 'x'.repeat(300 * 1024) } })).status).toBe(413)

    const library = await s.request('/music/v1/music/library', { headers: { authorization: `Bearer ${key}` } })
    expect(library.status).toBe(200)
    expect((await s.request('/music/v1/music/library')).status).toBe(401)
    // Only the music API is there, not the console's.
    expect((await s.request('/music/api/users')).status).toBe(404)
    expect((await s.request('/music/v1/nothing')).status).toBe(404)
  })

  it('signs in with a password for a key of its own, and signs out', async () => {
    const { s, cookie, key, call, signIn } = await setup()
    expect(key).toMatch(/^lms_[0-9A-Za-z]{32}$/)
    expect((await signIn('Dev', 'wrong')).status).toBe(401)
    expect((await signIn('Nobody', 'correct horse')).status).toBe(401)

    const me = await (await call('/auth/me')).json()
    expect(me.user).toMatchObject({ displayName: 'Dev', username: 'Dev' })
    expect(me.user.id).toMatch(/^[0-9A-Za-z]{16}$/)
    const keys = await (await s.request('/api/keys', { cookie })).json()
    expect(keys).toEqual([expect.objectContaining({ label: 'Last Music Player sign-in', app: 'lmp' })])

    expect((await call('/auth/logout', { body: {} })).status).toBe(200)
    expect((await call('/auth/me')).status).toBe(401)
    expect(await (await s.request('/api/keys', { cookie })).json()).toEqual([])
  })

  it('ends the sign-in unused for longest once there are too many', async () => {
    let time = Date.now()
    const { s, cookie, call, as } = await setup(() => new Date(time))
    const signIn = async () => (await (await s.request('/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })).json()).access_token as string
    time += 60_000
    const second = await signIn()
    time += 60_000
    // Used again, so it outlasts the second one.
    expect((await call('/auth/me')).status).toBe(200)
    for (let i = 0; i < 24; i++) await signIn()

    expect(await (await s.request('/api/keys', { cookie })).json()).toHaveLength(25)
    expect((await call('/auth/me')).status).toBe(200)
    expect((await as(second)('/auth/me')).status).toBe(401)
  })

  it('stops guessing after too many wrong passwords', async () => {
    const { signIn } = await setup()
    let last = 0
    for (let i = 0; i < 12; i++) last = (await signIn('Dev', `wrong ${i}`)).status
    expect(last).toBe(429)
  })

  it("doesn't let a web page use up someone's sign-in attempts", async () => {
    const { s } = await setup()
    const body = JSON.stringify({ name: 'Dev', password: 'a guess' })
    const headers = { 'content-type': 'text/plain', origin: 'https://elsewhere.test' }
    for (let i = 0; i < 12; i++) expect((await s.request('/v1/auth/password', { body, headers })).status).toBe(415)
    for (let i = 0; i < 25; i++) expect((await s.request('/v1/sign-in/key', { method: 'POST', headers })).status).toBe(401)
    expect((await s.request('/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })).status).toBe(201)
  })

  it('lists every song with cover links and durable links', async () => {
    const { library } = await setup()
    const lib = await library()
    expect(lib.tracks.map((t: { title: string }) => t.title).sort()).toEqual(['Opening', 'Signal', 'Undertow'])
    const opening = lib.tracks.find((t: { title: string }) => t.title === 'Opening')
    expect(opening).toMatchObject({ artist: 'Harbour Lights', album: 'Tidal', liked: false, provider: 'library' })
    expect(opening.id).toMatch(/^[0-9A-Za-z]{16}$/)
    expect(opening.sourceUrl).toMatch(/^https:\/\/lms\.invalid\/[0-9a-f]{12}\/track\/[0-9A-Za-z]{16}$/)
    // The Player takes a cover link of exactly 22 characters after /v1/music/art/.
    expect(opening.artworkUrl).toMatch(/^\/v1\/music\/art\/[A-Za-z0-9_-]{22}$/)
    expect(lib.tracks.find((t: { title: string }) => t.title === 'Signal').artworkUrl).toBeUndefined()
    expect(lib).toMatchObject({ liked: [], history: [], playlists: [] })
  })

  it('serves a cover only to a signed-in person', async () => {
    const { s, call, library } = await setup()
    const link = (await library()).tracks.find((t: { title: string }) => t.title === 'Opening').artworkUrl
    expect((await call(link.slice(3))).status).toBe(200)
    expect((await s.request(link)).status).toBe(401)
    expect((await call('/music/art/album_0000000000000000')).status).toBe(404)
  })

  it('keeps likes per person', async () => {
    const { s, cookie, call, as, library } = await setup()
    const [first] = (await library()).tracks
    expect((await call('/music/liked', { body: { track: first } })).status).toBe(200)
    // Again is fine; it is liked once.
    expect((await call('/music/liked', { body: { track: { sourceUrl: first.sourceUrl } } })).status).toBe(200)
    const lib = await library()
    expect(lib.liked.map((t: { id: string }) => t.id)).toEqual([first.id])
    expect(lib.tracks.find((t: { id: string }) => t.id === first.id).liked).toBe(true)

    // Someone else's library doesn't show it.
    const sam = await (await s.request('/api/users', { body: { name: 'Sam' }, cookie })).json()
    const { key: samKey } = await (await s.request('/api/keys', { body: { userId: sam.id, label: 'Sam', app: 'lmp' }, cookie })).json()
    expect((await library(as(samKey))).liked).toEqual([])

    expect((await call('/music/liked', { body: { track: { id: 'ZZZZZZZZZZZZZZZZ', title: 'x' } } })).status).toBe(404)
    expect((await call(`/music/liked?id=${first.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await library()).liked).toEqual([])
  })

  it('counts each play once, however often it is sent', async () => {
    const { call, library } = await setup()
    const [first] = (await library()).tracks
    const events = [
      { eventId: 'e1', track: first, playedAt: '2026-12-01T10:00:00.000Z', positionSec: 12 },
      { eventId: 'e2', track: first, playedAt: '2026-12-02T10:00:00.000Z', positionSec: 30 },
      { eventId: 'e3', track: { id: 'ZZZZZZZZZZZZZZZZ', title: 'gone' }, playedAt: '2026-12-02T10:00:00.000Z' },
    ]
    const sent = await (await call('/music/history/batch', { body: { events } })).json()
    expect(sent).toEqual({ accepted: ['e1', 'e2', 'e3'], duplicates: [] })
    const again = await (await call('/music/history/batch', { body: { events: events.slice(0, 1) } })).json()
    expect(again).toEqual({ accepted: [], duplicates: ['e1'] })

    const lib = await library()
    expect(lib.tracks.find((t: { id: string }) => t.id === first.id)).toMatchObject({ playCount: 2, lastPlayedAt: '2026-12-02T10:00:00.000Z' })
    expect(lib.history.map((h: { playedAt: string }) => h.playedAt)).toEqual(['2026-12-02T10:00:00.000Z', '2026-12-01T10:00:00.000Z'])

    expect((await call('/music/history', { method: 'DELETE' })).status).toBe(200)
    expect((await library()).history).toEqual([])
  })

  it('keeps a limited number of plays, dropping the oldest', async () => {
    const { s, call, library } = await setup()
    const [first] = (await library()).tracks
    const { id: userId } = s.deps.db.select({ id: users.id }).from(users).get()!
    s.deps.db.run(sql`
      with recursive n(i) as (select 1 union all select i + 1 from n where i < 250000)
      insert into lmp_plays (user_id, event_id, track_id, played_at, position_sec) select ${userId}, 'old' || i, ${first.id}, i, 0 from n`)

    const events = [{ eventId: 'new', track: first, playedAt: '2026-12-01T10:00:00.000Z' }]
    expect(await (await call('/music/history/batch', { body: { events } })).json()).toEqual({ accepted: ['new'], duplicates: [] })
    const kept = s.deps.db.get<{ n: number; oldest: number }>(sql`select count(*) n, min(played_at) oldest from lmp_plays`)
    expect(kept).toEqual({ n: 250_000, oldest: 2 })
  })

  it('keeps playlists in order and only for their owner', async () => {
    const { s, cookie, call, as, library } = await setup()
    const [a, b, c] = (await library()).tracks
    const created = await call('/music/playlists', { body: { name: 'Night', tracks: [a, b, a] } })
    expect(created.status).toBe(201)
    const { playlist } = await created.json()
    expect(playlist).toMatchObject({ name: 'Night', tracks: [expect.objectContaining({ id: a.id }), expect.objectContaining({ id: b.id })] })

    expect((await call(`/music/playlists/${playlist.id}/tracks`, { body: { track: c } })).status).toBe(200)
    expect((await call(`/music/playlists/${playlist.id}/tracks/${a.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await library()).playlists).toEqual([expect.objectContaining({ id: playlist.id, name: 'Night', tracks: [b.id, c.id] })])

    expect((await call(`/music/playlists/${playlist.id}`, { method: 'PATCH', body: { name: 'Late', tracks: [c, b] } })).status).toBe(200)
    expect((await library()).playlists).toEqual([expect.objectContaining({ name: 'Late', tracks: [c.id, b.id] })])

    const sam = await (await s.request('/api/users', { body: { name: 'Sam' }, cookie })).json()
    const { key: samKey } = await (await s.request('/api/keys', { body: { userId: sam.id, label: 'Sam', app: 'lmp' }, cookie })).json()
    expect((await as(samKey)(`/music/playlists/${playlist.id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await library(as(samKey))).playlists).toEqual([])

    expect((await call(`/music/playlists/${playlist.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await library()).playlists).toEqual([])
  })

  it('merges preferences', async () => {
    const { call } = await setup()
    // The first-run welcome needs an online catalogue, so it is always done here.
    const welcomeDone = { onboarding: { completedAt: expect.any(String) } }
    expect(await (await call('/music/preferences')).json()).toEqual({ preferences: welcomeDone })
    await call('/music/preferences', { method: 'PUT', body: { theme: 'dark', accent: 'teal' } })
    await call('/music/preferences', { method: 'PUT', body: { accent: null, dataSaver: true } })
    expect(await (await call('/music/preferences')).json()).toEqual({ preferences: { theme: 'dark', dataSaver: true, ...welcomeDone } })
    // What the Player sets itself is kept.
    await call('/music/preferences', { method: 'PUT', body: { onboarding: { completedAt: '2026-01-01T00:00:00.000Z' } } })
    expect((await (await call('/music/preferences')).json()).preferences.onboarding).toEqual({ completedAt: '2026-01-01T00:00:00.000Z' })
  })

  it('plays through signed links tied to the key', async () => {
    let clock = Date.parse('2026-12-22T12:00:00Z')
    const { s, call, library } = await setup(() => new Date(clock))
    const [first] = (await library()).tracks
    const res = await call('/music/resolve', { body: { url: first.sourceUrl } })
    expect(res.status).toBe(200)
    const { result } = await res.json()
    // What the file holds, for the Player's quality label.
    expect(result.audio).toEqual({ codec: 'flac', lossless: true, bitDepth: 16, sampleRate: 44_100, bitrate: 900_000 })
    const stream = new URL(result.streamUrl)
    expect(stream.origin).toBe('http://lms.test')
    expect(stream.pathname).toBe(`/v1/stream/a-${first.id}`)
    // The Player reads the expiry from the second part of the token.
    const token = stream.searchParams.get('media_token')!
    expect(token).toMatch(/^stream\.(\d+)\./)
    expect(Number(token.split('.')[1])).toBeGreaterThan(clock + 60 * 60 * 1000)

    // No other credential is needed, and ranges work.
    const played = await s.request(stream.pathname + stream.search, { headers: { range: 'bytes=0-9' } })
    expect(played.status).toBe(206)
    expect((await call(`/music/stream?url=${encodeURIComponent(result.streamUrl)}`)).status).toBe(200)

    // A link for one song doesn't open another, and a changed token doesn't work.
    // Its signature starts after the last dot; the last character alone may carry unused bits.
    const at = token.lastIndexOf('.') + 1
    const changed = token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1)
    const [, other] = (await library()).tracks
    expect((await s.request(`/v1/stream/a-${other.id}${stream.search}`)).status).toBe(403)
    expect((await s.request(`${stream.pathname}?media_token=${changed}`)).status).toBe(403)
    // A forged token made without the server secret doesn't work.
    const forged = streamToken(Buffer.alloc(32, 1), first.id, token.split('.')[2]!, clock + 1000)
    expect((await s.request(`${stream.pathname}?media_token=${forged}`)).status).toBe(403)

    // Expired links stop.
    clock += 7 * 60 * 60 * 1000
    expect((await s.request(stream.pathname + stream.search)).status).toBe(403)
  })

  it('ends stream links when the key goes', async () => {
    const { s, call, library } = await setup()
    const [first] = (await library()).tracks
    const { result } = await (await call('/music/resolve', { body: { url: first.sourceUrl } })).json()
    const stream = new URL(result.streamUrl)
    expect((await s.request(stream.pathname + stream.search)).status).toBe(200)
    await call('/auth/logout', { body: {} })
    expect((await s.request(stream.pathname + stream.search)).status).toBe(403)
  })

  it('leaves the Provider API its own stream links', async () => {
    const { s, cookie, library } = await setup()
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Player', app: 'lmp' }, cookie })).json()
    const [first] = (await library()).tracks
    expect((await s.request(`/v1/stream/t-${first.id}?access_token=${key}`)).status).toBe(200)
  })

  it('searches, finds lyrics and picks related songs', async () => {
    const { call, library } = await setup()
    const found = await (await call('/music/search?q=undertow')).json()
    expect(found.results.map((t: { title: string }) => t.title)).toEqual(['Undertow'])
    expect(await (await call('/music/lyrics?artist=x&title=Signal')).json()).toEqual({ found: false })
    const opening = (await library()).tracks.find((t: { title: string }) => t.title === 'Opening')
    const related = await (await call(`/music/related?sourceUrl=${encodeURIComponent(opening.sourceUrl)}`)).json()
    expect(related.results.length).toBe(2)
    expect(related.results.map((t: { id: string }) => t.id)).not.toContain(opening.id)
  })

  it('refuses every call without a valid key', async () => {
    const { s } = await setup()
    for (const p of ['/v1/auth/me', '/v1/music/library', '/v1/music/preferences', '/v1/music/search?q=a']) {
      expect((await s.request(p)).status).toBe(401)
      expect((await s.request(p, { headers: { authorization: 'Bearer lms_00000000000000000000000000000000' } })).status).toBe(401)
    }
  })
})

describe('Last Music Player catalogue from the library', () => {
  it('fills Home with rows of albums, artists and genres', async () => {
    const { call } = await setup()
    const res = await call('/music/catalog/discovery?storefront=in&includeCityChartGroups=true')
    expect(res.status).toBe(200)
    const { shelves } = await res.json()
    expect(shelves.map((s: { id: string }) => s.id)).toEqual(['albums', 'artists'])
    const [recent, artists] = shelves
    expect(recent).toMatchObject({ title: 'Albums', resourceType: 'album' })
    expect(recent.items.map((a: { title: string }) => a.title).sort()).toEqual(['Static', 'Tidal'])
    expect(recent.items.find((a: { title: string }) => a.title === 'Tidal')).toMatchObject({
      resourceType: 'album', artistName: 'Harbour Lights', trackCount: 2, artworkUrl: expect.stringMatching(/^\/v1\/music\/art\/[A-Za-z0-9_-]{22}$/),
    })
    expect(artists.items.map((a: { title: string }) => a.title).sort()).toEqual(['Glass Coast', 'Harbour Lights'])
  })

  it('adds a row for a genre with enough songs', async () => {
    const s = makeServer({ tagReader: async (file) => ({ common: { title: path.basename(file), artist: 'A', album: 'B', genres: ['Jazz'] }, format: { duration: 60 } }) as never })
    for (const n of [1, 2, 3, 4]) writeFile(s.deps.env.mediaRoot, `music/${n}.mp3`, 100)
    const cookie = await s.claim()
    await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })
    await s.deps.scanner.whenIdle()
    const { access_token } = await (await s.request('/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })).json()
    const { shelves } = await (await s.request('/v1/music/catalog/discovery?storefront=in', { headers: { authorization: `Bearer ${access_token}` } })).json()
    const jazz = shelves.find((x: { title: string }) => x.title === 'Jazz')
    expect(jazz).toMatchObject({ resourceType: 'song' })
    expect(jazz.items).toHaveLength(4)
    expect(jazz.items[0]).toMatchObject({ resourceType: 'song', provider: 'library', id: expect.stringMatching(/^[0-9A-Za-z]{16}$/), sourceUrl: expect.stringMatching(/^https:\/\/lms\.invalid\//) })
  })

  it('opens albums and artists from Home rows', async () => {
    const { call } = await setup()
    const { shelves } = await (await call('/music/catalog/discovery?storefront=in')).json()
    const tidal = shelves[0].items.find((a: { title: string }) => a.title === 'Tidal')
    const album = await (await call(`/music/catalog/albums/${tidal.catalogId}?storefront=in`)).json()
    expect(album.album).toMatchObject({ resourceType: 'album', title: 'Tidal' })
    expect(album.tracks.map((t: { title: string }) => t.title)).toEqual(['Opening', 'Undertow'])
    expect(album.tracks[0]).toMatchObject({ resourceType: 'song', albumCatalogId: tidal.catalogId })

    const harbour = shelves[1].items.find((a: { title: string }) => a.title === 'Harbour Lights')
    const artist = await (await call(`/music/catalog/artists/${harbour.catalogId}?storefront=in`)).json()
    expect(artist.artist).toMatchObject({ resourceType: 'artist', title: 'Harbour Lights' })
    expect(artist.topSongs).toHaveLength(2)
    expect(artist.albums.map((a: { title: string }) => a.title)).toEqual(['Tidal'])
    expect(artist.singles).toEqual([])
    expect((await call('/music/catalog/albums/0000000000000000?storefront=in')).status).toBe(404)
  })

  it('opens albums and artists by identity, as search and the library do', async () => {
    const { call, library } = await setup()
    const opening = (await library()).tracks.find((t: { title: string }) => t.title === 'Opening')
    const byId = await (await call(`/music/catalog/albums/detail?catalogId=${opening.albumCatalogId}`)).json()
    expect(byId.release).toMatchObject({ name: 'Tidal', provider: 'library', catalogId: opening.albumCatalogId })
    expect(byId.tracks.map((t: { id: string }) => t.id)).toContain(opening.id)
    const byName = await (await call('/music/catalog/albums/detail?name=tidal')).json()
    expect(byName.release.catalogId).toBe(opening.albumCatalogId)

    const artist = await (await call(`/music/catalog/artists/detail?catalogId=${opening.artistCatalogId}`)).json()
    expect(artist.artist).toMatchObject({ name: 'Harbour Lights', provider: 'library' })
    expect(artist.releases).toEqual([expect.objectContaining({ name: 'Tidal', releaseType: 'album' })])
    const albums = await (await call(`/music/catalog/artists/detail/view/full-albums?catalogId=${opening.artistCatalogId}&limit=50`)).json()
    expect(albums.items.map((a: { name: string }) => a.name)).toEqual(['Tidal'])
    expect((await (await call(`/music/catalog/artists/detail/view/singles?catalogId=${opening.artistCatalogId}`)).json()).items).toEqual([])

    const resolved = await (await call('/music/catalog/artists/resolve?storefront=in&name=harbour%20lights')).json()
    expect(resolved.artist).toMatchObject({ catalogId: opening.artistCatalogId })
    expect((await call('/music/catalog/artists/resolve?storefront=in&name=nobody')).status).toBe(404)

    const songAlbum = await (await call(`/music/catalog/songs/album?storefront=in&catalogId=${opening.id}`)).json()
    expect(songAlbum.album).toEqual({ provider: 'library', catalogId: opening.albumCatalogId, name: 'Tidal', artistName: 'Harbour Lights' })
  })

  it('searches songs, artists and albums at once', async () => {
    const { call } = await setup()
    const found = await (await call('/music/search/all?q=tidal')).json()
    expect(found.albums).toEqual([expect.objectContaining({ name: 'Tidal', provider: 'library' })])
    expect(found.songs.map((t: { title: string }) => t.title).sort()).toEqual(['Opening', 'Undertow'])
    const artists = await (await call('/music/search/all?q=glass')).json()
    expect(artists.artists).toEqual([expect.objectContaining({ name: 'Glass Coast', provider: 'library' })])
    expect(await (await call('/music/search/all?q=')).json()).toEqual({ songs: [], artists: [], albums: [], playlists: [] })
  })

  it('offers one region', async () => {
    const { call } = await setup()
    expect((await (await call('/music/catalog/storefronts')).json()).storefronts).toEqual([{ code: 'in', name: expect.any(String) }])
  })

  it('refuses the catalogue without a valid key', async () => {
    const { s } = await setup()
    for (const p of ['/v1/music/catalog/discovery?storefront=in', '/v1/music/catalog/storefronts', '/v1/music/search/all?q=a', '/v1/music/catalog/albums/detail?name=x']) {
      expect((await s.request(p)).status).toBe(401)
    }
  })
})

describe('request size limits on /v1', () => {
  it('refuses a body that is too large before reading it', async () => {
    const { call } = await setup()
    const huge = JSON.stringify({ events: [], pad: 'x'.repeat(5 * 1024 * 1024) })
    const res = await call('/music/history/batch', { body: huge })
    expect(res.status).toBe(413)
    // A big playlist still fits: 5000 songs of about 400 bytes each.
    const songs = Array.from({ length: 5000 }, (_, i) => ({ id: `x${String(i).padStart(15, '0')}`, title: 't'.repeat(300) }))
    expect((await call('/music/playlists', { body: { name: 'Big', tracks: songs } })).status).toBe(201)
    // The Provider API's own requests stay small.
    expect((await call('/resolve', { body: JSON.stringify({ url: 'x'.repeat(300 * 1024) }) })).status).toBe(413)
  })
})

describe('See all on Home rows', () => {
  /** 25 albums of one song each, all Jazz, by 25 artists. */
  async function bigLibrary() {
    const s = makeServer({
      tagReader: async (file) => {
        const n = path.basename(file, '.mp3')
        return { common: { title: `Song ${n}`, artist: `Artist ${n}`, album: `Album ${n}`, genres: ['Jazz'] }, format: { duration: 60 } } as never
      },
    })
    for (let n = 10; n < 35; n++) writeFile(s.deps.env.mediaRoot, `music/${n}.mp3`, 100)
    const cookie = await s.claim()
    await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })
    await s.deps.scanner.whenIdle()
    const { access_token } = await (await s.request('/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })).json()
    return (p: string) => s.request(`/v1${p}`, { headers: { authorization: `Bearer ${access_token}` } })
  }

  it('offers See all on every row and pages them in full', async () => {
    const call = await bigLibrary()
    const { shelves } = await (await call('/music/catalog/discovery?storefront=in')).json()
    for (const shelf of shelves) {
      expect(shelf.items).toHaveLength(20)
      expect(shelf.seeAll).toBe(true)
    }
    const ids = shelves.map((s: { id: string }) => s.id)
    expect(ids).toEqual(['albums', 'artists', expect.stringMatching(/^genre-[0-9a-f]{12}$/)])

    for (const id of ids) {
      const first = await (await call(`/music/catalog/shelves/${id}?storefront=in&offset=0&limit=10`)).json()
      expect(first.items).toHaveLength(10)
      expect(first.nextOffset).toBe(10)
      const last = await (await call(`/music/catalog/shelves/${id}?storefront=in&offset=20&limit=10`)).json()
      expect(last.items).toHaveLength(5)
      expect(last.nextOffset).toBeUndefined()
      const all = [...first.items, ...(await (await call(`/music/catalog/shelves/${id}?offset=10&limit=10`)).json()).items, ...last.items]
      expect(new Set(all.map((i: { catalogId: string }) => i.catalogId)).size).toBe(25)
    }
    expect((await call('/music/catalog/shelves/nope')).status).toBe(404)
  })

  it('pages an artist section opened from Home', async () => {
    const call = await bigLibrary()
    const { shelves } = await (await call('/music/catalog/discovery?storefront=in')).json()
    const artist = shelves[1].items[0]
    const songs = await (await call(`/music/catalog/artists/${artist.catalogId}/view/top-songs?storefront=in&limit=50`)).json()
    expect(songs).toMatchObject({ resourceType: 'song', items: [expect.objectContaining({ resourceType: 'song' })] })
    const albums = await (await call(`/music/catalog/artists/${artist.catalogId}/view/full-albums?storefront=in&limit=50`)).json()
    expect(albums.items).toEqual([expect.objectContaining({ releaseType: 'album' })])
    expect((await (await call(`/music/catalog/artists/${artist.catalogId}/view/singles?storefront=in`)).json()).items).toEqual([])
    expect((await call(`/music/catalog/artists/${artist.catalogId}/view/bogus`)).status).toBe(404)
  })
})
