export type MetaType = 'movie' | 'show'

export interface MetaCandidate {
  imdbId: string
  type: MetaType
  name: string
  year: number | null
  poster: string | null
}

export interface MetaEpisode {
  season: number
  episode: number
  name: string | null
  overview: string | null
  thumbnail: string | null
  released: string | null
}

export interface MetaDetail extends MetaCandidate {
  overview: string | null
  background: string | null
  genres: string[]
  releaseInfo: string | null
  episodes: MetaEpisode[]
}

/**
 * The catalogue couldn't be asked (offline, timed out, overloaded). Unlike a
 * null or empty answer, this says nothing about the title, so it must not be
 * recorded as "no match".
 */
export class MetadataUnavailable extends Error {
  constructor(message = "The catalogue can't be reached right now.") {
    super(message)
    this.name = 'MetadataUnavailable'
  }
}

/** Where titles, artwork and episode lists come from. Swappable so tests run offline. Throws MetadataUnavailable when it can't answer. */
export interface MetadataProvider {
  search(type: MetaType, query: string): Promise<MetaCandidate[]>
  get(type: MetaType, imdbId: string): Promise<MetaDetail | null>
}

/** Used when the server has no metadata source (tests, or lookups turned off). */
export const noMetadata: MetadataProvider = {
  search: async () => [],
  get: async () => null,
}
