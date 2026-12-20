import { describe, expect, it } from 'vitest'
import { matchKey, parseEpisode, parseMovie, parseSubtitleTags, splitTitleYear } from '../src/library/parse.js'

describe('parseMovie', () => {
  it.each([
    ['/m/The Long Harbour (2019)/The Long Harbour (2019).mkv', 'The Long Harbour', 2019],
    ['/m/The.Long.Harbour.2019.2160p.WEB-DL.x265.mkv', 'The Long Harbour', 2019],
    ['/m/Paper Lanterns (2021)/pl-final.mkv', 'Paper Lanterns', 2021],
    ['/m/2001 A Space Odyssey (1968).mkv', '2001 A Space Odyssey', 1968],
    ['/m/Blade Runner 2049 (2017) [1080p].mp4', 'Blade Runner 2049', 2017],
    ['/m/Some_Film_1080p_BluRay.mkv', 'Some Film', null],
    ['/m/untitled_04.mp4', 'untitled 04', null],
  ])('%s', (file, title, year) => {
    expect(parseMovie(file)).toEqual({ kind: 'movie', title, year })
  })
})

describe('parseEpisode', () => {
  it.each([
    ['Northbound/Season 02/Northbound.S02E06.mkv', 'Northbound', 2, 6, 6],
    ['Northbound/S02/Northbound.S02E06E07.1080p.mkv', 'Northbound', 2, 6, 7],
    ['Glass Coast (2023)/Season 1/Glass Coast - 1x03 - Tide.mkv', 'Glass Coast', 1, 3, 3],
    ['Glass Coast/Season 1/03 - Tide.mkv', 'Glass Coast', 1, 3, 3],
    ['Glass Coast/Specials/Episode 2.mkv', 'Glass Coast', 0, 2, 2],
    ['Show.Name.S01E02.720p.mkv', 'Show Name', 1, 2, 2],
  ])('%s', (rel, show, season, episode, episodeEnd) => {
    expect(parseEpisode(rel)).toMatchObject({ show, season, episode, episodeEnd })
  })

  it('reports a missing episode number', () => {
    expect(parseEpisode('Glass Coast/Specials/ep-x.mkv')).toMatchObject({ show: 'Glass Coast', season: 0, episode: null })
  })

  it('keeps the year of the show folder', () => {
    expect(parseEpisode('Glass Coast (2023)/S01E01.mkv')).toMatchObject({ show: 'Glass Coast', year: 2023 })
  })
})

describe('titles', () => {
  it('normalises keys so spelling differences still match', () => {
    expect(matchKey('Amélie & Co.', 2001)).toBe(matchKey('amelie and co', 2001))
    expect(splitTitleYear('Film (2020)')).toEqual({ title: 'Film', year: 2020 })
  })
})

describe('parseSubtitleTags', () => {
  it.each([
    ['Film (2019)', 'Film (2019).en.srt', 'eng', false],
    ['Film (2019)', 'Film (2019).eng.forced.srt', 'eng', true],
    ['Film (2019)', 'Film (2019).German.srt', 'ger', false],
    ['Film (2019)', 'Film (2019).srt', 'und', false],
  ])('%s + %s', (video, sub, lang, forced) => {
    expect(parseSubtitleTags(video, sub)).toEqual({ lang, forced })
  })

  it('ignores subtitles for another video', () => {
    expect(parseSubtitleTags('Film A', 'Film B.en.srt')).toBeNull()
  })
})
