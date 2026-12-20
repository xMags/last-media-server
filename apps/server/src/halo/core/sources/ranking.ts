// Copied from Halo (packages/core/src/sources/ranking.ts) at commit 7394a905, licensed GPL-3.0,
// combined here under GPL-3.0 section 13. Keep in step with Halo: the account
// API must resolve and rank exactly as Halo's own server does. Only import
// paths were changed.
import type { Stream } from '../addon/types.js'
import type { StreamsResult } from '../api/types.js'
import { parseStreamInfo, qualityRank, type Quality } from './streamInfo.js'

/**
 * Which source plays best on this device: the one rule every Halo client and
 * the Halo API order sources by. Pure, with no I/O, so the server's ranking
 * and a client's own ranking of the same streams cannot differ.
 *
 * The best picture the line can carry leads, whatever the screen: a 4K file
 * shown on a smaller screen still looks better than a 1080p file scaled up.
 * Within one resolution, a file of a sensible size comes before an oversized
 * one (a remux), so the pick is never a 100 GB file only because it is the
 * biggest; HDR comes before SDR, then the larger file, since more bitrate
 * means a better picture.
 *
 * The Kotlin and C++ apps carry copies of this rule; all are held to the
 * cases in `test/vectors/source-ranking.json`. Change a rule in all three,
 * with a case.
 */

/**
 * The line speed assumed before anything has measured it, in megabits per
 * second: enough for a 4K file of a sensible size, so a first run does not
 * write off 4K. Oversized files are kept down by their own rule, not by this.
 */
export const ASSUMED_LINE_MBPS = 100

/**
 * The share of the line a stream may use and still be called safe. A line
 * is never all available (other traffic, the debrid host's own pace), and a
 * file needing exactly the line's speed would buffer at every busy scene.
 */
export const LINE_HEADROOM = 0.7

/** Bounds of a kept line reading, in megabits per second. */
export const MIN_LINE_MBPS = 0.5
export const MAX_LINE_MBPS = 100_000

/**
 * The largest screen height the API still accepts in its retired
 * `screenHeight` parameter. Older apps send it; nothing ranks by it.
 */
export const MAX_SCREEN_HEIGHT = 100_000
/** A week: longer than any title, short enough to reject nonsense. */
export const MAX_RUNTIME_SECONDS = 604_800

/**
 * The bitrate, in megabits per second, above which a file of each resolution
 * is oversized: beyond what a good encode needs, as a remux is. A 2-hour 4K
 * film at 45 Mbps is about 40 GB.
 */
export const OVERSIZED_MBPS: Record<Quality, number> = {
  '2160p': 45,
  '1440p': 30,
  '1080p': 20,
  '720p': 10,
  '480p': 5,
  SD: 5,
}

/**
 * The runtime a file's size is judged against when the title's own is
 * unknown: two hours, a long film, so an episode is never called oversized
 * for lack of a runtime.
 */
export const ASSUMED_RUNTIME_SECONDS = 7200

/**
 * How a source sits on this line: it `fits`, or it needs more than the
 * line's safe share (`overBudget`, which may buffer). A source whose bitrate
 * is unknown fits.
 */
export type SourceFit = 'fits' | 'overBudget'

const FIT_TIER: Record<SourceFit, number> = { fits: 0, overBudget: 1 }

/** What the device says about itself. */
export interface RankingDevice {
  /** Measured line speed in megabits per second; 0 = not measured yet. */
  lineMbps: number
}

/** A device plus the title's runtime, which turns file sizes into bitrates. */
export interface StreamRankingInput extends RankingDevice {
  /**
   * Runtime of the video in seconds; 0 = unknown, so no file is checked
   * against the line and sizes are judged against [ASSUMED_RUNTIME_SECONDS].
   */
  runtimeSeconds: number
}

/** The facts of one source the rule reads. */
export interface RankableSource {
  /** True when already on the debrid; false and null rank the same. */
  cached: boolean | null
  quality: Quality | null
  /** True when the release names a high dynamic range (HDR10, Dolby Vision, HLG...). */
  hdr: boolean
  sizeBytes: number | null
  /** Megabits per second the file needs; 0 when its size or runtime is unknown. */
  neededMbps: number
}

/** A source's place in the best-first order (0 is the pick) and its fit. */
export interface SourceRank {
  rank: number
  fit: SourceFit
}

/** The share of the line, in megabits per second, a source may need and still fit. */
export function budgetMbps(lineMbps: number): number {
  return (lineMbps > 0 ? lineMbps : ASSUMED_LINE_MBPS) * LINE_HEADROOM
}

/**
 * Megabits per second a file of this size needs to play at its runtime; 0
 * when either is unknown. Computed in this order on every platform, so the
 * same inputs give the same number.
 */
export function neededMbps(sizeBytes: number | null, runtimeSeconds: number): number {
  if (sizeBytes == null || !(sizeBytes > 0) || !(runtimeSeconds > 0)) return 0
  return (sizeBytes * 8) / runtimeSeconds / 1_000_000
}

export function sourceFit(source: RankableSource, device: RankingDevice): SourceFit {
  if (source.neededMbps > 0 && source.neededMbps > budgetMbps(device.lineMbps)) return 'overBudget'
  return 'fits'
}

/**
 * Whether a file is bigger than its resolution needs: its bitrate is above
 * [OVERSIZED_MBPS]. The bitrate is `neededMbps` when the runtime is known,
 * else the size over [ASSUMED_RUNTIME_SECONDS]. A file of unknown size or
 * unknown resolution is never oversized.
 */
export function isOversized(source: RankableSource): boolean {
  if (source.quality === null) return false
  const mbps = source.neededMbps > 0 ? source.neededMbps : neededMbps(source.sizeBytes, ASSUMED_RUNTIME_SECONDS)
  return mbps > OVERSIZED_MBPS[source.quality]
}

interface Ranked {
  index: number
  source: RankableSource
  fit: SourceFit
  oversized: boolean
}

function compareRanked(a: Ranked, b: Ranked): number {
  const cached = (a.source.cached === true ? 0 : 1) - (b.source.cached === true ? 0 : 1)
  if (cached !== 0) return cached
  const tier = FIT_TIER[a.fit] - FIT_TIER[b.fit]
  if (tier !== 0) return tier
  // Nothing in this tier plays smoothly: the lightest file buffers least.
  if (a.fit === 'overBudget') {
    return a.source.neededMbps - b.source.neededMbps || qualityRank(a.source.quality) - qualityRank(b.source.quality)
  }
  const quality = qualityRank(a.source.quality) - qualityRank(b.source.quality)
  if (quality !== 0) return quality
  const oversized = Number(a.oversized) - Number(b.oversized)
  if (oversized !== 0) return oversized
  const hdr = Number(b.source.hdr) - Number(a.source.hdr)
  if (hdr !== 0) return hdr
  // Past the ceiling the extra size buys little: the smallest oversized file
  // first. Below it, bitrate is the quality signal left: the largest first.
  const larger = (b.source.sizeBytes ?? 0) - (a.source.sizeBytes ?? 0)
  return a.oversized ? -larger : larger
}

/**
 * Ranks sources best-first for this device. The answer is in input order:
 * entry `i` says where source `i` ranks and how it fits. Full ties keep their
 * input order (the sort is stable).
 */
export function rankSources(sources: readonly RankableSource[], device: RankingDevice): SourceRank[] {
  const ranked: Ranked[] = sources.map((source, index) => ({
    index,
    source,
    fit: sourceFit(source, device),
    oversized: isOversized(source),
  }))
  ranked.sort((a, b) => compareRanked(a, b) || a.index - b.index)
  const answer: SourceRank[] = new Array(sources.length)
  ranked.forEach((entry, position) => {
    answer[entry.index] = { rank: position, fit: entry.fit }
  })
  return answer
}

function clampLine(mbps: number): number {
  return Math.min(MAX_LINE_MBPS, Math.max(MIN_LINE_MBPS, mbps))
}

function isReading(mbps: number): boolean {
  return Number.isFinite(mbps) && mbps > 0
}

/**
 * The line speed to keep after a playback session, from the reading kept so
 * far and the session's peak. A faster peak is new evidence and replaces it.
 * A slower peak replaces it only when playback stalled for buffering, since a
 * file that never needed the full line says nothing about the line getting
 * slower. A session that measured nothing changes nothing, and "not measured
 * yet" (0) stays 0 rather than becoming the lower bound.
 */
export function foldLineSpeed(previousMbps: number, sessionPeakMbps: number, stalled: boolean): number {
  if (!isReading(sessionPeakMbps)) return isReading(previousMbps) ? clampLine(previousMbps) : 0
  if (!isReading(previousMbps)) return clampLine(sessionPeakMbps)
  if (sessionPeakMbps > previousMbps) return clampLine(sessionPeakMbps)
  if (stalled) return clampLine(sessionPeakMbps)
  return clampLine(previousMbps)
}

function boundedOrZero(value: number | undefined, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value > max) return 0
  return value
}

/**
 * The ranking inputs as every caller must use them: anything missing, not a
 * finite number, negative or out of bounds is unknown (0); the line speed is
 * kept to two decimals and the runtime to whole seconds, so a value sent to
 * the server is always written in plain decimals and reads back the same.
 */
export function normalizeRankingInput(input: Partial<StreamRankingInput> | undefined): StreamRankingInput {
  return {
    lineMbps: Math.round(boundedOrZero(input?.lineMbps, MAX_LINE_MBPS) * 100) / 100,
    runtimeSeconds: Math.round(boundedOrZero(input?.runtimeSeconds, MAX_RUNTIME_SECONDS)),
  }
}

/** Whether two ranking inputs would rank the same streams the same way. */
export function sameRankingInput(a: StreamRankingInput, b: StreamRankingInput): boolean {
  return a.lineMbps === b.lineMbps && a.runtimeSeconds === b.runtimeSeconds
}

/** The rule's facts of one stream, read from the addon's text. */
export function rankableStream(stream: Stream, runtimeSeconds: number): RankableSource {
  const info = parseStreamInfo(stream)
  return {
    cached: info.cached,
    quality: info.quality,
    hdr: info.dynamicRange !== null,
    sizeBytes: info.sizeBytes,
    neededMbps: neededMbps(info.sizeBytes, runtimeSeconds),
  }
}

/**
 * Annotates every stream of a streams answer with its `halo` rank and fit,
 * ranked across all the addons at once. The API and the on-device backend
 * both answer through this. Addons, their order and the order of streams
 * inside each stay as they were, so a client that ignores `halo` sees the
 * answer it always did. Any `halo` a stream already carried is replaced.
 */
export function rankStreamResults(result: StreamsResult, input: Partial<StreamRankingInput> | undefined): StreamsResult {
  const ranking = normalizeRankingInput(input)
  const sources = result.results.flatMap((group) =>
    group.streams.map((stream) => rankableStream(stream, ranking.runtimeSeconds)),
  )
  const ranks = rankSources(sources, ranking)
  let next = 0
  return {
    ...result,
    results: result.results.map((group) => ({
      ...group,
      streams: group.streams.map((stream) => ({ ...stream, halo: ranks[next++]! })),
    })),
  }
}

/**
 * A `halo` annotation as a client may trust it: a whole, non-negative rank and
 * a known fit. Anything else (an older server sends none; a server is still
 * untrusted input) reads as null. An older server's `exceedsScreen` reads as
 * `fits`: the screen no longer ranks anything.
 */
export function readSourceRank(value: unknown): SourceRank | null {
  if (typeof value !== 'object' || value === null) return null
  const { rank, fit } = value as { rank?: unknown; fit?: unknown }
  if (typeof rank !== 'number' || !Number.isSafeInteger(rank) || rank < 0) return null
  if (fit === 'exceedsScreen') return { rank, fit: 'fits' }
  if (fit !== 'fits' && fit !== 'overBudget') return null
  return { rank, fit }
}
