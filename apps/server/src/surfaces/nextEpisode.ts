import type { Stream } from '../halo/core/addon/types.js'

/**
 * Which file follows which when Halo plays the next episode by itself. Halo
 * asks for a source of the next episode in exactly the same binge group as the
 * one playing, so the group decides whether playback carries on.
 */

/** The most episodes read out of one file, against a name that claims thousands. */
const MAX_EPISODES_PER_FILE = 50

export interface EpisodeFile {
  season: number | null
  episode: number | null
  episodeEnd: number | null
}

/** The episode numbers a file holds: several for a double episode, none when its number is unknown. */
export function episodesIn(file: EpisodeFile): number[] {
  if (file.season === null || file.episode === null) return []
  const first = file.episode
  const count = Math.min((file.episodeEnd ?? first) - first + 1, MAX_EPISODES_PER_FILE)
  return Array.from({ length: count }, (_, i) => first + i)
}

/** Whether any episode has more than one file, such as a 4K and a 1080p copy. */
export function hasEpisodeCopies(files: readonly EpisodeFile[]): boolean {
  const seen = new Set<string>()
  for (const file of files) {
    for (const episode of episodesIn(file)) {
      const key = `${file.season}:${episode}`
      if (seen.has(key)) return true
      seen.add(key)
    }
  }
  return false
}

/**
 * The binge group of one file. A show with one file per episode is one group,
 * so playback carries on when the quality changes along the way. Only a show
 * with copies keeps them apart by picture (`1080p`, `2160p HDR10`).
 */
export function bingeGroup(serverId: string, picture: string | null, hasCopies: boolean): string {
  const show = `lms-${serverId}`
  return hasCopies ? `${show}-${picture ?? 'file'}` : show
}

/**
 * The copy to carry on with when the next episode has none in the watched
 * group: the best one no taller than what is being watched, since the device
 * and line are known to manage that, or else the smallest there is.
 */
export function closestCopy(streams: readonly Stream[], watchedGroup: string): Stream | null {
  const copies = streams.map((stream) => ({ stream, height: groupHeight(stream.behaviorHints?.bingeGroup) ?? 0 }))
  if (!copies.length) return null

  const watchedHeight = groupHeight(watchedGroup) ?? Infinity
  const manageable = copies.filter((copy) => copy.height <= watchedHeight)
  const best = manageable.length
    ? manageable.reduce((a, b) => (b.height > a.height ? b : a))
    : copies.reduce((a, b) => (b.height < a.height ? b : a))
  return best.stream
}

function groupHeight(group: string | undefined): number | null {
  const match = /-(\d+)p\b/.exec(group ?? '')
  return match ? Number(match[1]) : null
}
