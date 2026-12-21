import fs from 'node:fs'
import path from 'node:path'
import type { Prober } from '../src/library/probe.js'
import type { StillMaker } from '../src/media/stills.js'
import type { MetaDetail, MetadataProvider } from '../src/metadata/provider.js'
import { makeServer } from './helpers.js'
export const CATALOGUE: MetaDetail[] = [
  { imdbId: 'tt1111111', type: 'movie', name: 'The Long Harbour', year: 2019, poster: 'https://img/p1', overview: 'A film.', background: null, genres: ['Drama'], releaseInfo: '2019', episodes: [] },
  { imdbId: 'tt3333333', type: 'movie', name: 'Untitled Project', year: 2020, poster: null, overview: null, background: null, genres: [], releaseInfo: '2020', episodes: [] },
  {
    imdbId: 'tt2222222', type: 'show', name: 'Northbound', year: 2021, poster: null, overview: null, background: null, genres: [], releaseInfo: '2021–',
    episodes: [6, 7].map((e) => ({ season: 2, episode: e, name: `Ep ${e}`, overview: null, thumbnail: null, released: null })),
  },
  { imdbId: 'tt4444444', type: 'show', name: 'Glass Coast', year: 2023, poster: null, overview: null, background: null, genres: [], releaseInfo: '2023', episodes: [] },
]

export const fakeMetadata: MetadataProvider = {
  search: async (type, q) =>
    CATALOGUE.filter((m) => m.type === type && m.name.toLowerCase().includes(q.toLowerCase())).map(({ imdbId, type: t, name, year, poster }) => ({ imdbId, type: t, name, year, poster })),
  get: async (type, id) => CATALOGUE.find((m) => m.type === type && m.imdbId === id) ?? null,
}

export function writeFile(root: string, rel: string, bytes = 1000): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, Buffer.alloc(bytes, rel.length % 251))
  return full
}

export async function setupLibraries(opts: { prober?: Prober; stillMaker?: StillMaker } = {}) {
  const s = makeServer({ metadata: fakeMetadata, prober: opts.prober, stillMaker: opts.stillMaker })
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
