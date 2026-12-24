import { describe, expect, it } from 'vitest'
import { silentLogger } from '../src/log.js'
import { createCinemeta } from '../src/metadata/cinemeta.js'

const SHOW = { id: 'tt2222222', name: 'Harbour Lights', releaseInfo: '2019-2021' }

/** The catalogue, answering every request with the same JSON. */
const catalogueAnswering = (answer: unknown) => createCinemeta(silentLogger, async () => Response.json(answer))

describe('Cinemeta answers', () => {
  it('keeps a show when an episode has no air date', async () => {
    const videos = [
      { season: 1, episode: 1, name: 'Low Tide', released: '2019-03-01T00:00:00.000Z' },
      { season: 0, episode: 1, name: 'Unaired Pilot', released: null },
    ]
    const show = await catalogueAnswering({ meta: { ...SHOW, videos } }).get('show', SHOW.id)

    expect(show?.name).toBe('Harbour Lights')
    expect(show?.episodes.map((e) => [e.name, e.released])).toEqual([
      ['Low Tide', '2019-03-01T00:00:00.000Z'],
      ['Unaired Pilot', null],
    ])
  })

  it('reads an empty detail as missing', async () => {
    const empty = { poster: null, description: null, background: null, genres: null, videos: null }
    const show = await catalogueAnswering({ meta: { ...SHOW, ...empty } }).get('show', SHOW.id)

    expect(show).toMatchObject({ poster: null, overview: null, background: null, genres: [], episodes: [] })
  })

  it('leaves out an episode whose season or number is empty', async () => {
    const videos = [
      { season: null, episode: 1, name: 'No season' },
      { season: 1, episode: null, number: null, name: 'No number' },
      { season: 1, episode: null, number: 2, name: 'High Tide' },
    ]
    const show = await catalogueAnswering({ meta: { ...SHOW, videos } }).get('show', SHOW.id)

    expect(show?.episodes.map((e) => [e.season, e.episode, e.name])).toEqual([[1, 2, 'High Tide']])
  })

  it('keeps every search result when one has no poster or year', async () => {
    const metas = [{ ...SHOW, poster: null, releaseInfo: null }, { id: 'tt3333333', name: 'Harbour Nights', year: 2020 }]
    const found = await catalogueAnswering({ metas }).search('show', 'harbour')

    expect(found.map((c) => [c.name, c.year])).toEqual([['Harbour Lights', null], ['Harbour Nights', 2020]])
  })
})
