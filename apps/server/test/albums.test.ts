import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { mainArtist, type TagReader } from '../src/library/music.js'
import { releaseType } from '../src/music/releaseType.js'
import { writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

/** Albums whose files name no album artist, and what counts as a single. */

type Tags = { title: string; artist: string; album?: string; albumArtist?: string; year?: number }
type Item = { catalogId: string; title: string; artistName: string; trackCount: number; releaseType: string }

async function library(files: Record<string, Tags>) {
  const byPath = new Map(Object.entries(files))
  let root = ''
  const tagReader: TagReader = async (file) => {
    const tags = byPath.get(path.relative(path.join(root, 'music'), file).split(path.sep).join('/'))
    return tags ? ({ common: tags, format: { duration: 60 } } as never) : null
  }
  let clock = Date.parse('2026-12-01T12:00:00Z')
  const s = makeServer({ tagReader, now: () => new Date((clock += 1000)) })
  root = s.deps.env.mediaRoot
  for (const name of byPath.keys()) writeFile(root, `music/${name}`, 100)
  const cookie = await s.claim()
  const lib = await (await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })).json()
  await s.deps.scanner.whenIdle()
  /** Files every song again from other tags, as after an update that reads them anew. */
  const retag = async (tags: Record<string, Tags>) => {
    for (const [name, t] of Object.entries(tags)) {
      byPath.set(name, t)
      writeFile(root, `music/${name}`, 200)
    }
    await rescan()
  }
  const { access_token } = await (await s.request('/v1/auth/password', { body: { name: 'Dev', password: 'correct horse' } })).json()
  const send = (p: string, init: { method?: string; body?: unknown } = {}) => s.request(`/v1${p}`, { ...init, headers: { authorization: `Bearer ${access_token}` } })
  const get = async (p: string) => (await send(p)).json()
  const shelf = async (id: string): Promise<Item[]> => (await get(`/music/catalog/shelves/${id}?limit=100`)).items
  const rescan = async () => {
    await s.request(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
  }
  return { get, send, rescan, retag, albums: () => shelf('albums'), artists: () => shelf('artists'), remove: (name: string) => fs.rmSync(path.join(root, 'music', name)) }
}

const summary = (albums: Item[]) => albums.map((a) => `${a.title} / ${a.artistName} / ${a.trackCount}`).sort()

describe('albums without an album artist', () => {
  it('joins songs by different singers, and keeps the album under each of them', async () => {
    const { get, albums, artists, rescan } = await library({
      'a.mp3': { title: 'One', artist: 'Kailash', album: 'The Film', year: 2018 },
      'b.mp3': { title: 'Two', artist: 'Jayashri', album: 'The Film', year: 2018 },
      'c.mp3': { title: 'Three', artist: 'Neeti, Kaala', album: 'the film', year: 2018 },
    })
    const [film, ...others] = await albums()
    expect(others).toEqual([])
    expect(film).toMatchObject({ artistName: 'Various Artists', trackCount: 3, releaseType: 'album' })
    expect((await get(`/music/catalog/albums/${film!.catalogId}`)).tracks.map((t: { title: string }) => t.title)).toEqual(['One', 'Three', 'Two'])

    const singers = await artists()
    expect(singers.map((a) => a.title).sort()).toEqual(['Jayashri', 'Kailash', 'Neeti'])
    const kailash = await get(`/music/catalog/artists/${singers.find((a) => a.title === 'Kailash')!.catalogId}`)
    expect(kailash.albums.map((a: Item) => a.catalogId)).toEqual([film!.catalogId])
    expect(kailash.topSongs.map((t: { title: string }) => t.title)).toEqual(['One'])

    // Another scan changes nothing, the album's id included.
    await rescan()
    expect((await albums()).map((a) => a.catalogId)).toEqual([film!.catalogId])
  })

  it('gives the album to the artist of most of its songs', async () => {
    const { albums } = await library({
      'a.mp3': { title: 'One', artist: 'Main', album: 'Record' },
      'b.mp3': { title: 'Two', artist: 'Main', album: 'Record' },
      'c.mp3': { title: 'Three', artist: 'Main, Guest', album: 'Record' },
    })
    expect(summary(await albums())).toEqual(['Record / Main / 3'])
  })

  it('keeps albums apart that differ in folder, year or tagged album artist', async () => {
    const { albums } = await library({
      'x/a.mp3': { title: 'One', artist: 'A', album: 'Hits', year: 2001 },
      'x/b.mp3': { title: 'Two', artist: 'B', album: 'Hits', year: 2001 },
      'x/c.mp3': { title: 'Three', artist: 'C', album: 'Hits', year: 2009 },
      'y/a.mp3': { title: 'Four', artist: 'D', album: 'Hits', year: 2001 },
      'y/b.mp3': { title: 'Five', artist: 'E', album: 'Hits', year: 2001 },
      'x/d.mp3': { title: 'Six', artist: 'F', albumArtist: 'F', album: 'Hits', year: 2001 },
    })
    expect(summary(await albums())).toEqual(['Hits / C / 1', 'Hits / F / 1', 'Hits / Various Artists / 2', 'Hits / Various Artists / 2'])
  })

  it('joins disc folders, and leaves songs with no album tag alone', async () => {
    const { albums } = await library({
      'Set/CD1/a.mp3': { title: 'One', artist: 'A', album: 'Set' },
      'Set/CD2/b.mp3': { title: 'Two', artist: 'B', album: 'Set' },
      'Loose/c.mp3': { title: 'Three', artist: 'C' },
      'Loose/d.mp3': { title: 'Four', artist: 'D' },
    })
    expect(summary(await albums())).toEqual(['Loose / C / 1', 'Loose / D / 1', 'Set / Various Artists / 2'])
  })

  it('goes back to the one singer left when the others are deleted', async () => {
    const { albums, artists, rescan, remove } = await library({
      'a.mp3': { title: 'One', artist: 'A', album: 'Pair' },
      'b.mp3': { title: 'Two', artist: 'B', album: 'Pair' },
    })
    expect(summary(await albums())).toEqual(['Pair / Various Artists / 2'])
    remove('b.mp3')
    await rescan()
    expect(summary(await albums())).toEqual(['Pair / A / 1'])
    expect((await artists()).map((a) => a.title)).toEqual(['A'])
  })
})

describe('Home rows', () => {
  it('keep albums and singles apart, newest first', async () => {
    const files = {
      'a.mp3': { title: 'Alone', artist: 'A', album: 'Alone' },
      'b.mp3': { title: 'One', artist: 'B', album: 'Record' },
      'c.mp3': { title: 'Two', artist: 'C', album: 'Two - Single' },
    }
    const rows = async (l: { get: (p: string) => Promise<{ shelves: Array<{ title: string; items: Item[] }> }> }) =>
      (await l.get('/music/catalog/discovery')).shelves.slice(0, 2).map((s) => [s.title, s.items.map((a) => a.title)])
    expect(await rows(await library(files))).toEqual([['Albums', ['Record']], ['Singles', ['Two - Single', 'Alone']]])
    const withEp = await library({ ...files, 'd.mp3': { title: 'Three', artist: 'D', album: 'Short - EP' } })
    expect(await rows(withEp)).toEqual([['Albums', ['Record']], ['Singles & EPs', ['Short - EP', 'Two - Single', 'Alone']]])
  })
})

describe('date added', () => {
  it('stays when an album is filed under another artist', async () => {
    const { albums, retag } = await library({
      'a.mp3': { title: 'One', artist: 'A', album: 'Older' },
      'b.mp3': { title: 'Two', artist: 'B', album: 'Newer' },
    })
    expect((await albums()).map((a) => a.title)).toEqual(['Newer', 'Older'])
    await retag({ 'a.mp3': { title: 'One', artist: 'C', album: 'Older' } })
    expect(summary(await albums())).toEqual(['Newer / B / 1', 'Older / C / 1'])
    expect((await albums()).map((a) => a.title)).toEqual(['Newer', 'Older'])
  })
})

describe('identical copies of a file', () => {
  const song = { title: 'Rang', artist: 'A', albumArtist: 'A', album: 'Rang - Single' }
  type Song = { id: string; title: string; liked: boolean; playCount?: number }

  it.each([['a.mp3', 'Folder/a.mp3'], ['Folder/a.mp3', 'a.mp3']])('are one song everywhere, and keep likes when %s goes', async (gone, other) => {
    const { get, send, rescan, remove } = await library({ 'a.mp3': song, 'Folder/a.mp3': song, 'b.mp3': { title: 'Other', artist: 'A', albumArtist: 'A', album: 'Rang - Single' } })
    const [single] = (await get('/music/catalog/shelves/singles')).items
    expect(single.trackCount).toBe(2)
    expect((await get(`/music/catalog/albums/${single.catalogId}`)).tracks.map((t: Song) => t.title)).toEqual(['Other', 'Rang'])
    expect((await get('/music/search/all?q=rang')).songs.filter((t: Song) => t.title === 'Rang')).toHaveLength(1)
    const rang = async (): Promise<Song[]> => (await get('/music/library')).tracks.filter((t: Song) => t.title === 'Rang')
    const [kept] = await rang()
    expect((await send('/music/liked', { body: { track: { ...kept } } })).ok).toBe(true)

    // Whichever file is the one shown.
    remove(gone)
    await rescan()
    const left = await rang()
    expect(left).toEqual([expect.objectContaining({ liked: true })])
    remove(other)
    await rescan()
    expect(await rang()).toEqual([])
  })

  it('are not other versions of a song', async () => {
    const { get, retag } = await library({ 'a.mp3': song, 'Folder/a.mp3': song })
    expect((await get('/music/library')).tracks).toHaveLength(1)
    // Another size: another encoding.
    await retag({ 'Folder/a.mp3': song })
    expect((await get('/music/library')).tracks).toHaveLength(2)
  })
})

describe('main artist', () => {
  it('reads the first name of a credit, and leaves names with their own comma or "&" whole', () => {
    const cases: Record<string, string> = {
      'A.R. Rahman, Shreya Ghoshal & Kumar Vishwas': 'A.R. Rahman',
      'Aditi Paul, Deepu, Manoj Muntashir': 'Aditi Paul',
      'One; Two': 'One',
      'Main feat. Guest': 'Main',
      'Main (ft. Guest)': 'Main',
      'Simon & Garfunkel': 'Simon & Garfunkel',
      'Tyler, The Creator': 'Tyler, The Creator',
      'Tyler, The Creator, Guest': 'Tyler, The Creator',
      'Earth, Wind & Fire': 'Earth, Wind & Fire',
      'Daft Punk': 'Daft Punk',
      'AC/DC': 'AC/DC',
      'Left Feature': 'Left Feature',
    }
    for (const [credit, main] of Object.entries(cases)) expect(mainArtist(credit)).toBe(main)
  })

  it('is found at once in a very long name', () => {
    const spaces = ' '.repeat(20_000)
    const started = performance.now()
    expect(mainArtist(`Main${spaces}(${spaces}feat. Guest)`)).toBe('Main')
    expect(mainArtist(`Main${spaces}Other`)).toBe(`Main${spaces}Other`)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('is the only artist sent, while guests still find the song', async () => {
    const { get, artists, albums } = await library({
      'a.mp3': { title: 'One', artist: 'Main, Guest & Other', album: 'First' },
      'b.mp3': { title: 'Two', artist: 'Main', album: 'Second' },
    })
    expect((await artists()).map((a) => a.title)).toEqual(['Main'])
    expect((await albums()).map((a) => a.artistName)).toEqual(['Main', 'Main'])
    const found = await get('/music/search/all?q=guest')
    expect(found.songs.map((t: { title: string; artist: string }) => [t.title, t.artist])).toEqual([['One', 'Main']])
    expect((await get('/music/catalog/artists/resolve?name=Main%2C%20Guest%20%26%20Other')).artist).toMatchObject({ title: 'Main' })
  })
})

describe('releaseType', () => {
  it('goes by the name, not by how many songs are here', () => {
    const of = (name: string, onlyTitle: string | null) => releaseType({ name, onlyTitle })
    expect(of('Judi Jodi (From "Ramayana") [HINDI] - Single', 'Judi Jodi - HINDI')).toBe('single')
    expect(of('Night Drive - EP', null)).toBe('ep')
    expect(of('Jaikal Mahakal (From "Goodbye")', 'Jaikal Mahakal')).toBe('single')
    expect(of('Ek Tha Tiger - Saiyaara', 'Saiyaara')).toBe('single')
    expect(of('Film \u2013 Song (Reprise)', 'Song')).toBe('single')
    expect(of('Bahubali- The Conclusion', 'Conclusion')).toBe('album')
    expect(of('Film - Songs', 'Song')).toBe('album')
    expect(of('3 Idiots', 'Behti Hawa Sa Tha Woh')).toBe('album')
    expect(of('Every Single', 'Other')).toBe('album')
    expect(of('(Untitled)', '[Other]')).toBe('album')
    expect(of('Many', null)).toBe('album')
  })
})
