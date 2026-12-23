import { describe, expect, it } from 'vitest'
import { bingeGroup, closestCopy, episodesIn, hasEpisodeCopies } from '../src/surfaces/nextEpisode.js'

const file = (episode: number, episodeEnd = episode, season = 1) => ({ season, episode, episodeEnd })
const copy = (picture: string) => ({ url: `https://lms.test/${picture}`, behaviorHints: { bingeGroup: bingeGroup('abc', picture, true) } })

describe('carrying on with the next episode', () => {
  it('reads every episode out of a file, within reason', () => {
    expect(episodesIn(file(6, 7))).toEqual([6, 7])
    expect(episodesIn(file(1, 9999))).toHaveLength(50)
    expect(episodesIn({ season: 1, episode: null, episodeEnd: null })).toEqual([])
  })

  it('tells a show with copies from one with a single file per episode', () => {
    expect(hasEpisodeCopies([file(1), file(2), file(1, 1, 2)])).toBe(false)
    expect(hasEpisodeCopies([file(1), file(2), file(2)])).toBe(true)
    // A double episode next to a single copy of its second half.
    expect(hasEpisodeCopies([file(1, 2), file(2)])).toBe(true)
  })

  it('keeps one group for a show without copies, whatever the quality', () => {
    expect(bingeGroup('abc', '1080p', false)).toBe(bingeGroup('abc', '720p', false))
    expect(bingeGroup('abc', '1080p', true)).not.toBe(bingeGroup('abc', '720p', true))
  })

  it('takes the best copy no taller than the one watched, or else the smallest', () => {
    const watching = (picture: string) => bingeGroup('abc', picture, true)
    const streams = [copy('2160p HDR10'), copy('720p'), copy('480p')]
    expect(closestCopy(streams, watching('1080p'))).toBe(streams[1])
    expect(closestCopy(streams, watching('2160p'))).toBe(streams[0])
    expect(closestCopy(streams.slice(0, 1), watching('1080p'))).toBe(streams[0])
    expect(closestCopy([], watching('1080p'))).toBeNull()
  })
})
