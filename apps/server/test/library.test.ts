import fs from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { libraries, libraryFolders, mediaFiles, subtitles, titles } from '../src/db/schema.js'
import { linkToken } from '../src/media/signing.js'
import { setupLibraries, writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'
describe('library scan', () => {
  it('finds, matches and reports files', async () => {
    const { s, cookie } = await setupLibraries()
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
    const { s, root, cookie, movies } = await setupLibraries()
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

  it('skips small .ts files as source code and keeps transport-stream video', async () => {
    const { s, root, movies } = await setupLibraries()
    writeFile(root, 'movies/src/index.ts', 2000)
    writeFile(root, 'movies/Recording (2021).ts', 1024 * 1024)
    s.deps.scanner.enqueue(s.deps.db.select().from(libraries).all().find((l) => l.publicId === movies.id)!.id)
    await s.deps.scanner.whenIdle()
    const paths = s.deps.db.select({ p: mediaFiles.path }).from(mediaFiles).all().map((r) => r.p)
    expect(paths.some((p) => p.endsWith('Recording (2021).ts'))).toBe(true)
    expect(paths.some((p) => p.endsWith('index.ts'))).toBe(false)
  })

  it('never scans the system and app folders the picker hides', async () => {
    const { s, root, movies } = await setupLibraries()
    writeFile(root, 'movies/AppData/cache/clip (2020).mp4')
    writeFile(root, 'movies/node_modules/pkg/demo (2020).mp4')
    writeFile(root, 'movies/Extras (2020)/Extras (2020).mp4')
    s.deps.scanner.enqueue(s.deps.db.select().from(libraries).all().find((l) => l.publicId === movies.id)!.id)
    await s.deps.scanner.whenIdle()
    // Relative to the media root: the test's own temp folder may sit under an AppData.
    const paths = s.deps.db.select({ p: mediaFiles.path }).from(mediaFiles).all().map((r) => path.relative(root, r.p))
    expect(paths.some((p) => p.includes('Extras (2020).mp4'))).toBe(true)
    expect(paths.some((p) => p.includes('AppData') || p.includes('node_modules'))).toBe(false)
  })

  it('adds a folder only once when two requests race for it', async () => {
    const { s, cookie, root } = await setupLibraries()
    fs.mkdirSync(path.join(root, 'race'))
    const body = (name: string) => ({ body: { name, kind: 'movies', folders: ['race'] }, cookie })
    const codes = (await Promise.all([s.request('/api/libraries', body('One')), s.request('/api/libraries', body('Two'))])).map((r) => r.status).sort()
    expect(codes).toEqual([201, 409])
    await s.deps.scanner.whenIdle()
  })

  it('renames a library while one of its folders is missing', async () => {
    const { s, cookie, root } = await setupLibraries()
    fs.mkdirSync(path.join(root, 'usb'))
    const lib = await (await s.request('/api/libraries', { body: { name: 'USB', kind: 'movies', folders: ['usb'] }, cookie })).json()
    await s.deps.scanner.whenIdle()
    fs.rmSync(path.join(root, 'usb'), { recursive: true })
    expect((await s.request(`/api/libraries/${lib.id}`, { method: 'PATCH', body: { name: 'USB drive' }, cookie })).status).toBe(200)
    // Its own stored folders are accepted unchanged; a new missing one is not.
    expect((await s.request(`/api/libraries/${lib.id}`, { method: 'PATCH', body: { name: 'USB', folders: lib.folders }, cookie })).status).toBe(200)
    expect((await s.request(`/api/libraries/${lib.id}`, { method: 'PATCH', body: { folders: [...lib.folders, 'nope'] }, cookie })).status).toBe(400)
    await s.deps.scanner.whenIdle()
  })

  it('refuses a second library with the same name, in any case', async () => {
    const { s, cookie, root, shows } = await setupLibraries()
    fs.mkdirSync(path.join(root, 'more'))
    const res = await s.request('/api/libraries', { body: { name: 'films', kind: 'movies', folders: ['more'] }, cookie })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('name_taken')
    expect((await s.request(`/api/libraries/${shows.id}`, { method: 'PATCH', body: { name: 'FILMS' }, cookie })).status).toBe(409)
    expect((await s.request(`/api/libraries/${shows.id}`, { method: 'PATCH', body: { name: 'TV shows' }, cookie })).status).toBe(200)
  })

  it('flags libraries that shared a folder before overlaps were refused', async () => {
    const { s, cookie, movies } = await setupLibraries()
    const films = s.deps.db.select().from(libraries).all().find((l) => l.publicId === movies.id)!
    const tv = s.deps.db.select().from(libraries).all().find((l) => l.publicId !== movies.id)!
    const [folder] = s.deps.db.select().from(libraryFolders).where(eq(libraryFolders.libraryId, films.id)).all()
    s.deps.db.insert(libraryFolders).values({ libraryId: tv.id, path: folder!.path }).run()
    const list = await (await s.request('/api/libraries', { cookie })).json()
    expect(list.map((l: { name: string; overlaps: string[] }) => [l.name, l.overlaps])).toEqual([['Films', ['TV Shows']], ['TV Shows', ['Films']]])
  })

  it('fixes a match by hand and keeps it on rescan', async () => {
    const { s, cookie, movies } = await setupLibraries()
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
    const { s, cookie } = await setupLibraries()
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

  it('browses folders inside the media root, with what each holds and which library has it', async () => {
    const { s, cookie, root, movies } = await setupLibraries()
    fs.mkdirSync(path.join(root, 'Windows'))
    fs.mkdirSync(path.join(root, 'loose'))
    fs.writeFileSync(path.join(root, 'loose', 'Show.S01E01.mkv'), 'x'.repeat(10))
    fs.writeFileSync(path.join(root, 'loose', 'Show.S01E02.mkv'), 'x'.repeat(10))
    fs.writeFileSync(path.join(root, 'loose', 'song.flac'), 'x'.repeat(5))
    // TypeScript source shares the .ts extension with MPEG-TS video; small ones aren't counted.
    fs.writeFileSync(path.join(root, 'loose', 'index.ts'), 'export {}')
    fs.mkdirSync(path.join(root, 'dev'))
    const res = await (await s.request('/api/browse', { cookie })).json()
    // System folders are hidden from the picker.
    expect(res.folders.map((f: { name: string }) => f.name)).toEqual(['dev', 'loose', 'movies', 'tv'])
    expect(res.parent).toBeNull()
    expect(res.crumbs).toEqual([{ name: 'Media', path: res.root }])
    const [, loose, mov, tv] = res.folders
    expect(loose).toMatchObject({ videos: 2, episodes: 2, audio: 1, bytes: 25, complete: true, hasFolders: false, library: null, holds: [] })
    expect(mov).toMatchObject({ videos: 2, hasFolders: true, library: { id: movies.id, name: 'Films' } })
    expect(tv.library.name).toBe('TV Shows')
    expect(res.here.holds.sort()).toEqual([movies.id, tv.library.id].sort())

    const inside = await (await s.request(`/api/browse?path=${encodeURIComponent(mov.path)}`, { cookie })).json()
    expect(inside.crumbs.map((c: { name: string }) => c.name)).toEqual(['Media', 'movies'])
    expect(inside.here.library.name).toBe('Films')
  })

  it('refuses a folder that overlaps another library, and nested picks', async () => {
    const { s, cookie, root } = await setupLibraries()
    const same = await s.request('/api/libraries', { body: { name: 'Again', kind: 'movies', folders: ['movies'] }, cookie })
    expect(same.status).toBe(409)
    expect((await same.json()).code).toBe('folder_in_use')
    const above = await s.request('/api/libraries', { body: { name: 'All', kind: 'movies', folders: ['.'] }, cookie })
    expect(above.status).toBe(409)
    fs.mkdirSync(path.join(root, 'other', 'inner'), { recursive: true })
    const nested = await s.request('/api/libraries', { body: { name: 'Nest', kind: 'movies', folders: ['other', 'other/inner'] }, cookie })
    expect((await nested.json()).code).toBe('folder_nested')
    // A library may keep and re-save its own folders.
    const [films] = await (await s.request('/api/libraries', { cookie })).json()
    const kept = await s.request(`/api/libraries/${films.id}`, { method: 'PATCH', body: { folders: films.folders }, cookie })
    expect(kept.status).toBe(200)
    await s.deps.scanner.whenIdle()
  })
})

describe('signed media links', () => {
  it('streams byte ranges for a valid key, and stops when the key is revoked', async () => {
    const { s, cookie } = await setupLibraries()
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
    const { s, cookie, shows } = await setupLibraries()
    const guest = await (await s.request('/api/users', { body: { name: 'Guest', allLibraries: false, libraryIds: [shows.id] }, cookie })).json()
    const key = await (await s.request('/api/keys', { body: { userId: guest.id, label: 'x', app: 'any' }, cookie })).json()
    const film = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('Harbour (2019).mkv'))!
    const ep = s.deps.db.select().from(mediaFiles).all().find((f) => f.path.endsWith('S02E06E07.mkv'))!
    const link = (f: typeof film) => `/media/f/${f.publicId}/${linkToken(s.deps.secret, 'f', f.publicId, key.id)}/x.mkv`
    expect((await s.request(link(film))).status).toBe(403)
    expect((await s.request(link(ep))).status).toBe(200)
  })
})
