import { z } from 'zod'
import type { Logger } from '../log.js'
import { type MetaCandidate, type MetaDetail, type MetaType, type MetadataProvider, MetadataUnavailable } from './provider.js'

/**
 * The public Stremio catalogue (the same source Halo shows by default). Needs no
 * key and gives IMDb ids, which is what lets Halo find our files from its own
 * catalogues. Responses are validated: it is an outside service. It sends null for
 * a detail it doesn't know, such as the air date of an unaired special.
 */
const BASE = 'https://v3-cinemeta.strem.io'
const TIMEOUT_MS = 10_000
const MIN_GAP_MS = 250 // at most ~4 requests a second

const Preview = z.object({
  id: z.string(),
  imdb_id: z.string().nullish(),
  name: z.string(),
  releaseInfo: z.string().nullish(),
  year: z.union([z.string(), z.number()]).nullish(),
  poster: z.string().nullish(),
})

const Video = z.object({
  season: z.number().nullish(),
  episode: z.number().nullish(),
  number: z.number().nullish(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  overview: z.string().nullish(),
  description: z.string().nullish(),
  thumbnail: z.string().nullish(),
  released: z.string().nullish(),
})

const Detail = Preview.extend({
  description: z.string().nullish(),
  background: z.string().nullish(),
  genres: z.array(z.string()).nullish(),
  videos: z.array(Video).nullish(),
})

const IMDB = /^tt\d{5,10}$/

function firstYear(v: string | number | null | undefined): number | null {
  const m = /(\d{4})/.exec(String(v ?? ''))
  return m ? Number(m[1]) : null
}

const stremioType = (t: MetaType) => (t === 'show' ? 'series' : 'movie')

export function createCinemeta(log: Logger, fetchImpl: typeof fetch = fetch): MetadataProvider {
  let next = 0
  const throttle = async () => {
    const now = Date.now()
    const wait = Math.max(0, next - now)
    next = Math.max(now, next) + MIN_GAP_MS
    if (wait) await new Promise((r) => setTimeout(r, wait))
  }

  const getJson = async (url: string): Promise<unknown> => {
    await throttle()
    let res: Response
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } })
    } catch (err) {
      log.warn('Metadata lookup failed', { url, error: (err as Error).message })
      throw new MetadataUnavailable()
    }
    // Overloaded or failing: no answer about the title. Any other refusal means it isn't there.
    if (res.status === 429 || res.status >= 500) {
      log.warn('Metadata lookup failed', { url, status: res.status })
      throw new MetadataUnavailable()
    }
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    try {
      return await res.json()
    } catch (err) {
      // Cut off mid-answer, or not JSON at all: nothing was learnt about the title.
      log.warn('Metadata lookup failed', { url, error: (err as Error).message })
      throw new MetadataUnavailable()
    }
  }

  const toCandidate = (p: z.infer<typeof Preview>, type: MetaType): MetaCandidate | null => {
    const imdbId = p.imdb_id ?? p.id
    if (!IMDB.test(imdbId)) return null
    return { imdbId, type, name: p.name, year: firstYear(p.year ?? p.releaseInfo), poster: p.poster ?? null }
  }

  return {
    async search(type, query) {
      const q = query.trim()
      if (!q) return []
      const data = await getJson(`${BASE}/catalog/${stremioType(type)}/top/search=${encodeURIComponent(q)}.json`)
      const parsed = z.object({ metas: z.array(Preview) }).safeParse(data)
      if (!parsed.success) return []
      return parsed.data.metas.flatMap((m) => toCandidate(m, type) ?? []).slice(0, 20)
    },

    async get(type, imdbId) {
      if (!IMDB.test(imdbId)) return null
      const data = await getJson(`${BASE}/meta/${stremioType(type)}/${imdbId}.json`)
      const parsed = z.object({ meta: Detail }).safeParse(data)
      if (!parsed.success) return null
      const m = parsed.data.meta
      const base = toCandidate(m, type)
      if (!base) return null
      const detail: MetaDetail = {
        ...base,
        overview: m.description ?? null,
        background: m.background ?? null,
        genres: m.genres ?? [],
        releaseInfo: m.releaseInfo ?? null,
        episodes: (m.videos ?? []).flatMap((v) => {
          const episode = v.episode ?? v.number
          if (v.season == null || episode == null) return []
          return [{
            season: v.season,
            episode,
            name: v.name ?? v.title ?? null,
            overview: v.overview ?? v.description ?? null,
            thumbnail: v.thumbnail ?? null,
            released: v.released ?? null,
          }]
        }),
      }
      return detail
    },
  }
}

/**
 * Picks the search result for a parsed file name: exact title (and year when
 * known) first. Returns null rather than guess between look-alikes.
 */
export function pickCandidate(candidates: MetaCandidate[], normalizedTitle: string, year: number | null, normalize: (s: string) => string): MetaCandidate | null {
  const same = candidates.filter((c) => normalize(c.name) === normalizedTitle)
  if (year !== null) {
    const exact = same.find((c) => c.year === year)
    if (exact) return exact
    // Release years differ by one between countries often enough to allow it.
    const near = same.filter((c) => c.year !== null && Math.abs(c.year - year) === 1)
    return near.length === 1 ? near[0]! : null
  }
  return same.length === 1 ? same[0]! : null
}
