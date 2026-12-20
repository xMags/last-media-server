import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SUBSONIC_KEY_PURPOSE, openText, sealText } from '../src/auth/crypto.js'
import type { TagReader } from '../src/library/music.js'
import { toXml } from '../src/surfaces/subsonic.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

const reader: TagReader = async (file) => {
  const name = path.basename(file)
  const tags: Record<string, object> = {
    '01.flac': { title: 'First Light', artist: 'The Northern Echo', album: 'Dawn', trackNumber: 1, year: 2018, genres: ['Folk'] },
    '02.flac': { title: 'Second Wind', artist: 'The Northern Echo', album: 'Dawn', trackNumber: 2, year: 2018, genres: ['Folk'] },
    '03.mp3': { title: 'Bright', artist: 'Ash Grove', album: 'Embers', trackNumber: 1, year: 2021, genres: ['Rock'] },
  }
  return tags[name] ? ({ common: tags[name], format: { duration: 120 } } as never) : null
}

async function setup() {
  const s = makeServer({ tagReader: reader })
  const root = s.deps.env.mediaRoot
  writeFile(root, 'music/Northern Echo/Dawn/01.flac', 5000)
  writeFile(root, 'music/Northern Echo/Dawn/02.flac', 5000)
  writeFile(root, 'music/Northern Echo/Dawn/folder.png', 20)
  fs.writeFileSync(path.join(root, 'music/Northern Echo/Dawn/01.lrc'), '[00:01.00]hello\n[00:02.50]again')
  writeFile(root, 'music/Ash Grove/Embers/03.mp3', 4000)
  const cookie = await s.claim()
  const lib = await (await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })).json()
  await s.deps.scanner.whenIdle()
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Phone', app: 'subsonic' }, cookie })).json()
  const salt = 'c19b2d'
  const auth = `u=${encodeURIComponent(owner.name)}&t=${createHash('md5').update(key + salt).digest('hex')}&s=${salt}&v=1.16.1&c=test`
  const call = async (method: string, extra = '') => {
    const res = await s.request(`/rest/${method}?${auth}&f=json${extra ? `&${extra}` : ''}`)
    return (await res.json())['subsonic-response']
  }
  return { s, key, owner, cookie, lib, auth, call }
}

describe('Subsonic sign-in', () => {
  it('accepts token, plain, enc: and API key sign-in', async () => {
    const { s, key, owner, call } = await setup()
    expect((await call('ping')).status).toBe('ok')
    const hex = Buffer.from(key).toString('hex')
    for (const q of [`u=${owner.name}&p=${key}`, `u=${owner.name}&p=enc:${hex}`, `apiKey=${key}`]) {
      const r = (await (await s.request(`/rest/ping.view?${q}&f=json`)).json())['subsonic-response']
      expect(r).toMatchObject({ status: 'ok', openSubsonic: true })
    }
  })

  it('answers wrong passwords with error 40 in the API format', async () => {
    const { s, owner } = await setup()
    const res = await s.request(`/rest/ping?u=${owner.name}&p=wrong&f=json`)
    expect(res.status).toBe(200)
    expect((await res.json())['subsonic-response']).toMatchObject({ status: 'failed', error: { code: 40 } })
    const xml = await (await s.request(`/rest/ping?u=${owner.name}&p=wrong`)).text()
    expect(xml).toContain('status="failed"')
    expect(xml).toContain('<error code="40"')
    expect((await (await s.request(`/rest/ping?apiKey=nope&u=x&f=json`)).json())['subsonic-response'].error.code).toBe(43)
  })

  it('refuses keys made for other apps as passwords, and revoked keys', async () => {
    const { s, owner, cookie, key } = await setup()
    const other = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'TV', app: 'halo' }, cookie })).json()
    const r = (await (await s.request(`/rest/ping?u=${owner.name}&p=${other.key}&f=json`)).json())['subsonic-response']
    expect(r.error.code).toBe(40)
    const keys = await (await s.request('/api/keys', { cookie })).json()
    const sub = keys.find((k: { app: string }) => k.app === 'subsonic')
    await s.request(`/api/keys/${sub.id}`, { method: 'DELETE', cookie })
    const after = (await (await s.request(`/rest/ping?u=${owner.name}&p=${key}&f=json`)).json())['subsonic-response']
    expect(after.error.code).toBe(40)
  })
})

describe('Subsonic browsing and playback', () => {
  it('lists folders, artists by index letter, and albums', async () => {
    const { call } = await setup()
    const folders = (await call('getMusicFolders')).musicFolders.musicFolder
    expect(folders).toHaveLength(1)
    expect(typeof folders[0].id).toBe('number')
    const index = (await call('getArtists')).artists.index
    // "The Northern Echo" files under N, not T.
    expect(index.map((i: { name: string }) => i.name)).toEqual(['A', 'N'])
    const northern = index[1].artist[0]
    const artist = (await call('getArtist', `id=${northern.id}`)).artist
    expect(artist.album.map((a: { name: string }) => a.name)).toEqual(['Dawn'])
    const album = (await call('getAlbum', `id=${artist.album[0].id}`)).album
    expect(album).toMatchObject({ name: 'Dawn', songCount: 2, year: 2018, coverArt: artist.album[0].id })
    expect(album.song.map((x: { title: string; track: number }) => `${x.track} ${x.title}`)).toEqual(['1 First Light', '2 Second Wind'])
    expect(album.song[0]).toMatchObject({ suffix: 'flac', contentType: 'audio/flac', duration: 120, isDir: false })
    expect(album.song[0].path).toBe('The Northern Echo/Dawn/01.flac')
  })

  it('searches, lists everything for an empty query, and pages album lists', async () => {
    const { call } = await setup()
    const found = (await call('search3', 'query=bright')).searchResult3
    expect(found.song.map((x: { title: string }) => x.title)).toEqual(['Bright'])
    const all = (await call('search3', 'query=&songCount=500')).searchResult3
    expect(all.song).toHaveLength(3)
    const list = (await call('getAlbumList2', 'type=alphabeticalByName&size=1&offset=1')).albumList2.album
    expect(list.map((a: { name: string }) => a.name)).toEqual(['Embers'])
    const genres = (await call('getGenres')).genres.genre
    expect(genres).toEqual([{ value: 'Folk', songCount: 2, albumCount: 1 }, { value: 'Rock', songCount: 1, albumCount: 1 }])
  })

  it('streams with ranges and serves cover art', async () => {
    const { s, auth, call } = await setup()
    const [song] = (await call('search3', 'query=first')).searchResult3.song
    const part = await s.request(`/rest/stream?${auth}&id=${song.id}`, { headers: { range: 'bytes=100-199' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 100-199/5000')
    const cover = await s.request(`/rest/getCoverArt?${auth}&id=${song.coverArt}`)
    expect(cover.headers.get('content-type')).toBe('image/png')
    const missing = await call('getSong', 'id=AAAAAAAAAAAAAAAA')
    expect(missing.error.code).toBe(70)
  })

  it('returns timed lyrics by song id', async () => {
    const { call } = await setup()
    const [song] = (await call('search3', 'query=first')).searchResult3.song
    const [lyrics] = (await call('getLyricsBySongId', `id=${song.id}`)).lyricsList.structuredLyrics
    expect(lyrics).toMatchObject({ synced: true, displayTitle: 'First Light' })
    expect(lyrics.line).toEqual([{ start: 1000, value: 'hello' }, { start: 2500, value: 'again' }])
  })

  it('accepts form posts', async () => {
    const { s, auth } = await setup()
    const res = await s.request('/rest/ping', { method: 'POST', body: `${auth}&f=json`, headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect((await res.json())['subsonic-response'].status).toBe('ok')
  })

  it('hides music a member may not see', async () => {
    const { s, cookie } = await setup()
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [] }, cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: guest.id, label: 'x', app: 'subsonic' }, cookie })).json()
    const r = (await (await s.request(`/rest/search3?u=Guest&p=${key}&query=&f=json`)).json())['subsonic-response']
    expect(r.status).toBe('ok')
    expect(r.searchResult3.song).toEqual([])
    expect((await (await s.request(`/rest/startScan?u=Guest&p=${key}&f=json`)).json())['subsonic-response'].error.code).toBe(50)
  })
})

describe('helpers', () => {
  it('writes XML with attributes, children and text', () => {
    expect(toXml('a', { x: 1, y: 'q"<', list: [{ value: 'Rock', n: 2 }], gone: undefined })).toBe('<a x="1" y="q&quot;&lt;"><list n="2">Rock</list></a>')
  })

  it('seals secrets so only the same secret and purpose open them', () => {
    const secret = Buffer.alloc(32, 1)
    const sealed = sealText(secret, SUBSONIC_KEY_PURPOSE, 'lms_abc')
    expect(sealed).not.toContain('lms_abc')
    expect(openText(secret, SUBSONIC_KEY_PURPOSE, sealed)).toBe('lms_abc')
    expect(openText(secret, 'other', sealed)).toBeNull()
    expect(openText(Buffer.alloc(32, 2), SUBSONIC_KEY_PURPOSE, sealed)).toBeNull()
    expect(openText(secret, SUBSONIC_KEY_PURPOSE, sealed.slice(0, -2) + 'AA')).toBeNull()
  })
})
