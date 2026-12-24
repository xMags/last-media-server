import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TagReader } from '../src/library/music.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

/** This server as Last Music Player's playback addon: lmp/playbackAddon.ts. */

interface Tags {
  title: string
  artist: string
  album: string
  albumArtist?: string
  trackNumber: number
  duration?: number
}

const TAGS: Record<string, Tags> = {
  '01.flac': { title: 'Opening', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 1 },
  '02.flac': { title: 'Undertow (feat. Mira Vale)', artist: 'Harbour Lights feat. Mira Vale', album: 'Tidal', trackNumber: 2 },
  '03.flac': { title: 'Opening (Live)', artist: 'Harbour Lights', album: 'Tidal', trackNumber: 3, duration: 260 },
  'cafe.mp3': { title: 'Café Señorita', artist: 'Élan', album: 'Été', trackNumber: 1 },
  'signal.mp3': { title: 'Signal', artist: 'Glass Coast', album: 'Static', trackNumber: 1 },
  'signal.ape': { title: 'Signal', artist: 'Glass Coast', album: 'Static', trackNumber: 2 },
  'secret.mp3': { title: 'Secret Song', artist: 'Hidden Act', album: 'Private', trackNumber: 1 },
}

const reader: TagReader = async (file) => {
  const tags = TAGS[path.basename(file)]
  if (!tags) return null
  return { common: { ...tags }, format: { duration: tags.duration ?? 200, codec: 'FLAC' } } as never
}

type Init = { method?: string; body?: unknown; headers?: Record<string, string> }
interface HomeSong {
  id: string
  title: string
  artworkUrl?: string
}
interface HomeRow {
  id: string
  title: string
  songs: HomeSong[]
}

const PRIVATE_ALBUM = 'private/Hidden Act/Private'

async function setup() {
  const s = makeServer({ tagReader: reader })
  const root = s.deps.env.mediaRoot
  for (const file of ['01.flac', '02.flac', '03.flac']) writeFile(root, `music/Harbour Lights/Tidal/${file}`, 4000)
  writeFile(root, 'music/Harbour Lights/Tidal/cover.jpg', 30)
  writeFile(root, 'music/Élan/Été/cafe.mp3', 3000)
  writeFile(root, 'music/Glass Coast/Static/signal.mp3', 3000)
  writeFile(root, 'music/Glass Coast/Static/signal.ape', 3500)
  writeFile(root, `${PRIVATE_ALBUM}/secret.mp3`, 3000)
  writeFile(root, `${PRIVATE_ALBUM}/cover.jpg`, 30)

  const cookie = await s.claim()
  const addLibrary = async (name: string, folder: string) =>
    (await s.request('/api/libraries', { body: { name, kind: 'music', folders: [folder] }, cookie })).json()
  const shared = await addLibrary('Music', 'music')
  await addLibrary('Private', 'private')
  await s.deps.scanner.whenIdle()

  const makeKey = async (userId: string) =>
    (await s.request('/api/keys', { body: { userId, label: 'Player', app: 'lmp' }, cookie })).json()
  const as = (key: string) => (p: string, init: Init = {}) =>
    s.request(`/player${p}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } })

  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const { key, id: keyId } = await makeKey(owner.id)
  const call = as(key)
  const match = async (body: object, get = call) => {
    const { candidates } = await (await get('/v1/match', { body })).json()
    return candidates as Array<{ id: string; title: string; artist: string; durationMs: number }>
  }
  const home = async (get = call): Promise<HomeRow[]> => (await (await get('/v1/home')).json()).rows

  /** Someone who may see only the shared library. */
  const guest = async () => {
    const sam = await (await s.request('/api/users', { body: { name: 'Sam' }, cookie })).json()
    await s.request(`/api/users/${sam.id}`, {
      method: 'PATCH',
      body: { allLibraries: false, libraryIds: [shared.id] },
      cookie,
    })
    return as((await makeKey(sam.id)).key)
  }
  const revoke = () => s.request(`/api/keys/${keyId}`, { method: 'DELETE', cookie })
  return { s, key, call, match, home, guest, revoke }
}

const titles = (songs: Array<{ title: string }>) => songs.map((song) => song.title)

describe('playback addon: address and key', () => {
  it('says what it is without a key', async () => {
    const { s } = await setup()
    const res = await s.request('/player/manifest')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect(await res.json()).toEqual({
      name: expect.any(String),
      contract: 1,
      capabilities: ['match', 'prepare', 'stream', 'home'],
    })
  })

  it('refuses a wrong key before it looks at the request', async () => {
    const { s } = await setup()
    const wrong = { authorization: `Bearer lms_${'x'.repeat(32)}` }
    const attempts: Array<[string, Init]> = [
      ['/v1/match', { body: 'not json' }],
      ['/v1/match', { body: {} }],
      ['/v1/match', { body: { title: 'x'.repeat(100 * 1024) } }],
      ['/v1/prepare/nothing', { method: 'POST' }],
      ['/v1/stream/nothing', {}],
      ['/v1/home', {}],
    ]
    for (const [p, init] of attempts) {
      expect((await s.request(`/player${p}`, { ...init, headers: wrong })).status).toBe(401)
      expect((await s.request(`/player${p}`, init)).status).toBe(401)
    }
  })

  it('takes the key in the address too, and stops when it is revoked', async () => {
    const { s, key, call, match, revoke } = await setup()
    const [song] = await match({ title: 'Opening' })
    const stream = `/player/v1/stream/${song!.id}?access_token=${key}`
    expect((await s.request(stream)).status).toBe(200)

    await revoke()
    expect((await s.request(stream)).status).toBe(401)
    expect((await call('/v1/match', { body: { title: 'Opening' } })).status).toBe(401)
  })

  it('answers unknown addresses with an error, never the console', async () => {
    const { s, call } = await setup()
    expect((await s.request('/player')).status).toBe(404)
    expect((await call('/v1/nothing')).status).toBe(404)
  })
})

describe('playback addon: match', () => {
  it('refuses a request without a title, or a very large one', async () => {
    const { call } = await setup()
    for (const body of [{}, { title: '  ' }, 'not json']) {
      expect((await call('/v1/match', { body })).status).toBe(400)
    }
    expect((await call('/v1/match', { body: { title: 'x'.repeat(100 * 1024) } })).status).toBe(413)
  })

  it('offers the asked-for version first', async () => {
    const { match } = await setup()
    const artists = ['Harbour Lights']
    const studio = await match({ title: 'opening', artists, album: 'Tidal', durationMs: 201_000 })
    expect(titles(studio)).toEqual(['Opening', 'Opening (Live)'])
    expect(studio[0]).toEqual({
      id: expect.stringMatching(/^[0-9A-Za-z]{16}$/),
      title: 'Opening',
      artist: 'Harbour Lights',
      durationMs: 200_000,
    })
    expect(titles(await match({ title: 'Opening (Live)', artists }))[0]).toBe('Opening (Live)')
    expect(titles(await match({ title: 'Opening', artists, durationMs: 260_000 }))[0]).toBe('Opening (Live)')
  })

  it('sees past accents, case and punctuation', async () => {
    const { match } = await setup()
    expect(titles(await match({ title: 'CAFE SENORITA!', artists: ['elan'] }))).toEqual(['Café Señorita'])
    expect(titles(await match({ title: 'Café Señorita' }))).toEqual(['Café Señorita'])
  })

  it('finds a song by its guest, and with or without the guest in the title', async () => {
    const { match } = await setup()
    for (const artists of [['Mira Vale'], ['Harbour Lights'], ['Harbour Lights, Mira Vale & Someone']]) {
      const [song] = await match({ title: 'Undertow', artists })
      expect(song).toMatchObject({ title: 'Undertow (feat. Mira Vale)', artist: 'Harbour Lights feat. Mira Vale' })
    }
    expect(await match({ title: 'Undertow [Remastered] ft. Mira Vale', artists: ['Harbour Lights'] })).toHaveLength(1)
  })

  it('offers nothing when nothing is close', async () => {
    const { match } = await setup()
    expect(await match({ title: 'Something Else', artists: ['Harbour Lights'] })).toEqual([])
    expect(await match({ title: 'Opening', artists: ['Another Band'] })).toEqual([])
    expect(await match({ title: '???' })).toEqual([])
  })

  it('leaves out files Windows cannot play', async () => {
    const { match } = await setup()
    expect(await match({ title: 'Signal', artists: ['Glass Coast'] })).toHaveLength(1)
  })
})

describe('playback addon: prepare and stream', () => {
  it('prepares a known song only', async () => {
    const { call, match } = await setup()
    const [song] = await match({ title: 'Signal' })
    expect((await call(`/v1/prepare/${song!.id}`, { method: 'POST' })).status).toBe(204)
    expect((await call('/v1/prepare/0000000000000000', { method: 'POST' })).status).toBe(404)
  })

  it('streams with ranges, and answers for the headers only', async () => {
    const { call, match } = await setup()
    const [song] = await match({ title: 'Opening' })
    const address = `/v1/stream/${song!.id}`

    const head = await call(address, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('4000')
    expect(head.headers.get('accept-ranges')).toBe('bytes')
    expect((await head.arrayBuffer()).byteLength).toBe(0)

    const part = await call(address, { headers: { range: 'bytes=100-199' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-type')).toBe('audio/flac')
    expect(part.headers.get('content-range')).toBe('bytes 100-199/4000')
    expect((await part.arrayBuffer()).byteLength).toBe(100)

    expect((await call('/v1/stream/0000000000000000')).status).toBe(404)
  })
})

describe('playback addon: home', () => {
  it('lists new music with covers that open without the key, until it is revoked', async () => {
    const { s, key, call, home, revoke } = await setup()
    const rows = await home()
    expect(rows.map((row) => row.id)).toEqual(['recently-added'])
    const songs = rows[0]!.songs
    expect(songs).toHaveLength(6)
    // An album stays together, in its own order.
    const albumStart = titles(songs).indexOf('Opening')
    expect(titles(songs).slice(albumStart, albumStart + 3)).toEqual(['Opening', 'Undertow (feat. Mira Vale)', 'Opening (Live)'])

    const opening = songs.find((song) => song.title === 'Opening')!
    expect(opening).toMatchObject({ artists: ['Harbour Lights'], album: 'Tidal', durationMs: 200_000 })
    expect((await call(`/v1/stream/${opening.id}`, { method: 'HEAD' })).status).toBe(200)
    expect(songs.find((song) => song.title === 'Signal')!.artworkUrl).toBeUndefined()

    expect(opening.artworkUrl).toMatch(/^http:\/\/lms\.test\/player\/covers\//)
    expect(opening.artworkUrl).not.toContain(key)
    const cover = new URL(opening.artworkUrl!).pathname
    const opened = await s.request(cover)
    expect(opened.status).toBe(200)
    expect(opened.headers.get('content-type')).toBe('image/jpeg')
    expect((await s.request(`${cover.slice(0, -1)}${cover.endsWith('A') ? 'B' : 'A'}`)).status).toBe(403)

    await revoke()
    expect((await s.request(cover)).status).toBe(403)
  })

  it('adds what the person played and their playlists, at most six rows', async () => {
    const { s, key, home } = await setup()
    const all = (await home())[0]!.songs
    const [first, second] = [all[0]!, all[1]!]
    const post = (p: string, body: unknown) =>
      s.request(`/v1/music${p}`, { body, headers: { authorization: `Bearer ${key}` } })
    const play = (eventId: string, id: string, playedAt: string) => ({ eventId, track: { id }, playedAt })
    await post('/history/batch', {
      events: [
        play('1', first.id, '2026-12-01T10:00:00Z'),
        play('2', first.id, '2026-12-02T10:00:00Z'),
        play('3', second.id, '2026-12-03T10:00:00Z'),
      ],
    })
    await post('/playlists', { name: 'Empty' })
    for (const name of ['A', 'B', 'C', 'D']) {
      await post('/playlists', { name, tracks: [{ id: second.id }, { id: first.id }] })
    }

    const rows = await home()
    expect(rows.map((row) => row.title)).toEqual(['Recently added', 'Recently played', 'Most played', 'D', 'C', 'B'])
    expect(titles(rows[1]!.songs)).toEqual([second.title, first.title])
    expect(titles(rows[2]!.songs)).toEqual([first.title, second.title])
    expect(titles(rows[3]!.songs)).toEqual([second.title, first.title])
    expect(rows[3]!.id).toMatch(/^playlist-[0-9A-Za-z]{16}$/)
    expect((await home()).map((row) => row.id)).toEqual(rows.map((row) => row.id))
  })
})

describe('playback addon: library permissions', () => {
  it('keeps songs from people who may not see their library', async () => {
    const { match, home, guest } = await setup()
    const wanted = { title: 'Secret Song', artists: ['Hidden Act'] }
    const [secret] = await match(wanted)
    expect(secret).toBeDefined()

    const asGuest = await guest()
    expect(await match(wanted, asGuest)).toEqual([])
    expect((await asGuest(`/v1/stream/${secret!.id}`)).status).toBe(404)
    expect((await asGuest(`/v1/prepare/${secret!.id}`, { method: 'POST' })).status).toBe(404)
    const guestSongs = (await home(asGuest)).flatMap((row) => row.songs)
    expect(guestSongs).toHaveLength(5)
    expect(titles(guestSongs)).not.toContain('Secret Song')
  })
})
