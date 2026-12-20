// Copied from Halo (packages/core/src/sources/streamInfo.ts) at commit 7394a905, licensed GPL-3.0,
// combined here under GPL-3.0 section 13. Keep in step with Halo: the account
// API must resolve and rank exactly as Halo's own server does. Only import
// paths were changed.
import type { Stream } from '../addon/types.js'

/**
 * Stremio's stream objects carry no structured technical metadata — addons put
 * it in free text (`name` is usually the addon + quality badge, `title` the
 * release file name plus a line of emoji-decorated facts). Every client that
 * shows a useful source list therefore parses that text, and so do we.
 *
 * The rules here are deliberately conservative: a token has to look
 * unambiguous to be claimed, and anything unrecognised is simply left out
 * rather than guessed at. A wrong badge is worse than a missing one — the
 * whole point of the source list is deciding which file to commit to.
 */

/** Ordered best-first; the index doubles as the ranking weight. */
const QUALITY_ORDER = ['2160p', '1440p', '1080p', '720p', '480p', 'SD'] as const
export type Quality = (typeof QUALITY_ORDER)[number]

export interface StreamInfo {
  /** Release file name — the mono line that identifies the source. */
  filename: string
  quality: Quality | null
  /** `HDR10` / `DV` / `HLG`, when the release advertises one. */
  dynamicRange: string | null
  /** `HEVC 10-BIT`, `AV1`, `H.264`… */
  codec: string | null
  /** `ATMOS`, `DDP 5.1`, `DTS-HD`, `AAC`… */
  audio: string | null
  /** Bytes, from the behaviour hint when present, else parsed from the text. */
  sizeBytes: number | null
  /**
   * True when the addon says the file is already on the user's debrid (no
   * wait). Null means the addon didn't say — not "no".
   */
  cached: boolean | null
  /** Uppercased language tokens the release names, e.g. `['ENG', 'JPN']`. */
  languages: string[]
  /** Free-text line shown under the file name (seeders, provider, …). */
  detail: string
}

/** The file name hint is searched too: some addons put the release only there. */
function searchText(stream: Stream): string {
  return [stream.name, stream.title, stream.description, stream.behaviorHints?.filename]
    .filter(Boolean)
    .join('\n')
}

/**
 * Tokens that read as a quality but are not: the DTS-HD audio codec ("HD"
 * would claim 720p) and a `.ts` file extension ending a line ("TS" would
 * claim a telesync).
 */
const QUALITY_LOOKALIKES = /\bdts[-. ]?hd\b|\.ts$/gim

function matchQuality(source: string): Quality | null {
  const text = source.replace(QUALITY_LOOKALIKES, ' ')
  if (/\b(2160p?|4k|uhd)\b/i.test(text)) return '2160p'
  if (/\b1440p\b/i.test(text)) return '1440p'
  if (/\b1080p?\b|\bfullhd\b/i.test(text)) return '1080p'
  if (/\b720p?\b|\bhd\b/i.test(text)) return '720p'
  if (/\b480p?\b/i.test(text)) return '480p'
  if (/\b(sd|cam|ts)\b/i.test(text)) return 'SD'
  return null
}

function matchDynamicRange(text: string): string | null {
  // Dolby Vision is claimed only on the explicit tokens: a bare "DV" appears
  // in unrelated group names often enough to be untrustworthy.
  if (/\b(dolby[ .]?vision|dovi)\b/i.test(text) || /\bDV\b/.test(text)) return 'DV'
  if (/\bhdr10\+?\b/i.test(text)) return 'HDR10'
  if (/\bhlg\b/i.test(text)) return 'HLG'
  if (/\bhdr\b/i.test(text)) return 'HDR'
  return null
}

function matchCodec(text: string): string | null {
  const tenBit = /\b10[ .-]?bit\b/i.test(text)
  if (/\b(hevc|h[ .]?265|x265)\b/i.test(text)) return tenBit ? 'HEVC 10-BIT' : 'HEVC'
  if (/\bav1\b/i.test(text)) return tenBit ? 'AV1 10-BIT' : 'AV1'
  if (/\b(avc|h[ .]?264|x264)\b/i.test(text)) return 'H.264'
  if (/\bxvid\b/i.test(text)) return 'XVID'
  return null
}

/**
 * Each codec ends at anything but a letter rather than at a word break: the
 * channel count is usually glued on (`DDP5.1`, `AAC2.0`), and a digit after
 * the name is no break at all. `DD+` is how many releases spell DDP.
 */
function matchAudio(text: string): string | null {
  if (/\batmos(?![a-z])/i.test(text)) return 'ATMOS'
  if (/\btrue[ .]?hd(?![a-z])/i.test(text)) return 'TRUEHD'
  if (/\bdts[ .-]?hd(?![a-z])/i.test(text)) return 'DTS-HD'
  if (/\bdts(?![a-z])/i.test(text)) return 'DTS'
  if (/\b(ddp|dd\+|eac3|e-ac-3)(?![a-z])/i.test(text)) return matchChannels(text, 'DDP')
  if (/\b(dd|ac3)(?![a-z])/i.test(text)) return matchChannels(text, 'DD')
  if (/\baac(?![a-z])/i.test(text)) return matchChannels(text, 'AAC')
  if (/\bopus(?![a-z])/i.test(text)) return 'OPUS'
  if (/\bflac(?![a-z])/i.test(text)) return 'FLAC'
  return null
}

function matchChannels(text: string, codec: string): string {
  // No leading \b: the channel count is usually glued to the codec ("DDP5.1").
  const channels = /([2578])[ .]([01])(?!\d)/.exec(text)
  return channels ? `${codec} ${channels[1]}.${channels[2]}` : codec
}

const SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(GB|GiB|MB|MiB)\b/i

/**
 * Whole bytes. A size read from text ("29.35 GB") multiplies out to a
 * fraction, and an addon can send one too; anything that counts bytes, such as
 * the download engine, refuses a fraction outright.
 */
function wholeBytes(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null
  return Math.round(value)
}

function matchSize(text: string): number | null {
  const match = SIZE_RE.exec(text)
  if (!match) return null
  const value = Number(match[1]!.replace(',', '.'))
  if (!Number.isFinite(value) || value <= 0) return null
  return /^g/i.test(match[2]!) ? value * 1024 ** 3 : value * 1024 ** 2
}

/**
 * Debrid addons flag an already-downloaded file with a `+` in their bracketed
 * provider tag (`[RD+]`), a lightning bolt, or the word "cached"/"instant".
 * The bracketed `[RD download]` form is the explicit opposite — a bare
 * "download" anywhere in the text is not, since release names contain it.
 */
function matchCached(text: string): boolean | null {
  if (/\[\w{2,3}\+\]|⚡|\b(cached|instant)\b/i.test(text)) return true
  if (/\[\w{2,3}\s*download\]/i.test(text)) return false
  return null
}

const LANGUAGE_TOKENS = /\b(ENG|ENGLISH|JPN|JAPANESE|GER|FRE|FRENCH|SPA|SPANISH|ITA|KOR|CHI|HIN|RUS|POR|DUT|NOR|SWE|DAN|FIN|POL|TUR|ARA|MULTI|DUAL)\b/gi
const LANGUAGE_ALIASES: Record<string, string> = {
  ENGLISH: 'ENG',
  JAPANESE: 'JPN',
  FRENCH: 'FRE',
  SPANISH: 'SPA',
}

function matchLanguages(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(LANGUAGE_TOKENS)) {
    const token = match[0]!.toUpperCase()
    found.add(LANGUAGE_ALIASES[token] ?? token)
  }
  return [...found].slice(0, 4)
}

/**
 * Everything on the `title` after the file-name line: seeders, provider,
 * upload age. Emoji are stripped — the design's row is a single quiet line,
 * and addons are wildly inconsistent about which pictograms they use.
 */
function detailLine(stream: Stream, filename: string): string {
  const raw = stream.title || stream.description || ''
  const rest = raw
    .split('\n')
    .filter((line) => line.trim() && line.trim() !== filename)
    .join(' · ')
  return rest
    .replace(/[\p{Extended_Pictographic}️]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Shared by the fallback and the check below so they cannot disagree. */
const UNNAMED_FILENAME = 'Unnamed source'

function firstLine(value: string | undefined): string {
  return (value ?? '').split(/\r?\n/)[0]!.trim()
}

/**
 * Whether the name came from the stream rather than the shared placeholder,
 * which identifies nothing and must never decide that two sources are the
 * same file.
 */
export function hasIdentifyingFilename(info: StreamInfo): boolean {
  return info.filename.length > 0 && info.filename !== UNNAMED_FILENAME
}

export function parseStreamInfo(stream: Stream): StreamInfo {
  const text = searchText(stream)
  const filename =
    stream.behaviorHints?.filename ||
    firstLine(stream.title) ||
    firstLine(stream.description) ||
    firstLine(stream.name) ||
    UNNAMED_FILENAME

  return {
    filename,
    quality: matchQuality(text),
    dynamicRange: matchDynamicRange(text),
    codec: matchCodec(text),
    audio: matchAudio(text),
    sizeBytes: wholeBytes(stream.behaviorHints?.videoSize) ?? wholeBytes(matchSize(text)),
    cached: matchCached(text),
    languages: matchLanguages(text),
    detail: detailLine(stream, filename),
  }
}

/**
 * The marketing tier a resolution belongs to — what the design badges a source
 * with (`4K`, `FULL HD`, `HD`) rather than the raw line count.
 */
const TIERS: Record<Quality, string> = {
  '2160p': '4K',
  '1440p': '2K',
  '1080p': 'FULL HD',
  '720p': 'HD',
  '480p': 'SD',
  SD: 'SD',
}

export function qualityTier(quality: Quality | null): string {
  return quality ? TIERS[quality] : '—'
}

/** Pixel dimensions for a known tier; null when the quality is unknown. */
export function qualityResolution(quality: Quality | null): string | null {
  switch (quality) {
    case '2160p':
      return '3840 × 2160'
    case '1440p':
      return '2560 × 1440'
    case '1080p':
      return '1920 × 1080'
    case '720p':
      return '1280 × 720'
    case '480p':
      return '854 × 480'
    default:
      return null
  }
}

/** Rank weight for a quality; unknown sorts below everything recognised. */
export function qualityRank(quality: Quality | null): number {
  const index = quality ? QUALITY_ORDER.indexOf(quality) : -1
  return index === -1 ? QUALITY_ORDER.length : index
}
