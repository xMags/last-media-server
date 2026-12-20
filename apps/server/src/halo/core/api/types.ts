// Copied from Halo (packages/core/src/api/types.ts) at commit 7394a905, licensed GPL-3.0,
// combined here under GPL-3.0 section 13. Keep in step with Halo: the account
// API must resolve and rank exactly as Halo's own server does. Only import
// paths were changed.
import type { Manifest, MetaVideo, Stream, Subtitle } from '../addon/types.js'
import type { SourceRank } from '../sources/ranking.js'

/** DTOs shared between the Halo API and both clients. Timestamps are Unix ms. */

export interface AddonEntry {
  /**
   * Opaque server-assigned id; resolution endpoints are addressed by it.
   * Stable for as long as the addon stays installed — list saves only touch
   * entries whose transportUrl was added or removed.
   */
  id: string
  /**
   * Absent on global entries for non-admin callers: transport URLs can embed
   * secrets (e.g. debrid API keys), so only their opaque id leaves the server.
   * Always present on the caller's own entries — the manage flow re-sends them.
   */
  transportUrl?: string
  manifest: Manifest
  position: number
  /**
   * When true, the server has stripped this entry's catalogs from `manifest`
   * on the wire (streams/meta/subtitles are unaffected; the stored manifest
   * keeps them). Clients need no filtering — the flag exists so Settings can
   * tell "hidden" apart from "has no catalogs" and offer the un-hide toggle.
   * Admin-set on global entries, owner-set on personal ones.
   */
  hideCatalogs?: boolean
  /**
   * Personal entries only: the admin installs this same transport URL for
   * everyone, so the server skips this copy when resolving and strips its
   * catalogs on the wire (the global entry answers instead). The copy stays
   * installed and comes back into use if the global entry is removed.
   */
  providedGlobally?: boolean
  /**
   * Halo without an account only: set with `providedGlobally` when another
   * installed addon provides this one (its manifest's `providedAddons`), and
   * names that addon, for display.
   */
  providedBy?: string
}

/** Global addons (admin-managed, shown to everyone) plus the caller's own. */
export interface AddonsResponse {
  global: AddonEntry[]
  user: AddonEntry[]
}

/**
 * The authenticated user as returned by GET /auth/me. `isAdmin` is computed
 * server-side per request (OIDC groups claim / local is_admin column); the
 * client never derives it from the token itself.
 */
export interface Me {
  id: string
  username: string
  isAdmin: boolean
  createdAt: number
  /** The account's tier, e.g. `premium`, from a server that has tiers; absent otherwise. */
  plan?: string
  /**
   * Fingerprint of the account's profile picture, served by GET /auth/avatar;
   * absent when there is no picture or the server keeps none. It changes
   * exactly when the picture does, so clients cache the image by it.
   */
  avatarVersion?: string
}

export interface LibraryItem {
  /** `${type}:${metaId}`, e.g. "movie:tt0111161". */
  id: string
  type: string
  name: string
  poster?: string
  addedAt: number
  /** Soft delete so removals sync across devices instead of resurrecting. */
  removedAt?: number
  /** Client-set; the server keeps whichever write is newest (LWW). */
  updatedAt: number
}

/** Subtitle outline weight; maps to VLC freetype-outline-thickness (0/2/4/6). */
export type SubtitleOutline = 'none' | 'thin' | 'normal' | 'thick'

/** Synced user preferences. All fields optional; unknown fields round-trip. */
export interface UserSettings {
  /** ISO 639-2 code (e.g. "eng") the player auto-selects for audio tracks. */
  preferredAudioLang?: string
  /** ISO 639-2 code auto-applied for subtitles; unset = off by default. */
  preferredSubtitleLang?: string
  /** Audio language used when no track speaks `preferredAudioLang`. */
  secondaryAudioLang?: string
  /** Subtitle language used when none in `preferredSubtitleLang` is found. */
  secondarySubtitleLang?: string
  /** List add-on subtitles in the two languages above only; unset = off. */
  subtitlePreferredOnly?: boolean
  /** Player framing preference; cover crops proportionally, contain preserves the full frame. */
  videoFitMode?: 'cover' | 'contain'
  /** VLC subtitle text scale percentage. */
  subtitleScalePercent?: number
  /** VLC freetype font family for subtitles; unset = platform default. */
  subtitleFontFamily?: string
  /** Subtitle outline weight; unset = 'normal'. */
  subtitleOutline?: SubtitleOutline
  /** Subtitle drop shadow on/off; unset = on. */
  subtitleShadow?: boolean
  /** Subtitle text colour; unset = 'white'. */
  subtitleColor?: 'white' | 'yellow' | 'grey'
  /** A dark box behind the subtitle text; unset = off. */
  subtitleBackground?: boolean
  /** How far the subtitle line is raised, in percent of the picture's height (0 to 30); unset = 0. */
  subtitlePositionPercent?: number
  /** Playback speed multiplier. */
  playbackRate?: number
  /** Auto-advance to the next episode when one ends; unset = on. */
  autoplayNextEpisode?: boolean
  /**
   * The language Home's language catalogs (TMDB's "Language" row) are asked
   * for, as the catalog names it ("Hindi"); unset = the catalog's default.
   */
  catalogLanguage?: string
}

export interface SettingsPayload {
  value: UserSettings
  /** Client-set; the server keeps whichever write is newest (LWW). */
  updatedAt: number
}

/** Identifies which effective addon a resolution result came from. */
export interface AddonSource {
  id: string
  name: string
}

/** Per-addon failure surfaced by the fan-out resolution endpoints (no stack). */
export type AddonErrorCode = 'timeout' | 'upstream_http' | 'blocked_target' | 'invalid_response' | 'unavailable'

export interface AddonError {
  id: string
  /** Safe display name. Optional so new clients remain compatible with older servers. */
  name?: string
  /** Machine-readable safe category. Optional for compatibility with older servers. */
  code?: AddonErrorCode
  /** Upstream status only, never a response body. */
  status?: number
  /** Legacy compatibility field. New servers populate this with sanitized text only. */
  message: string
}

/**
 * One stream of GET /streams. `halo` is where it ranks across the whole
 * answer for the device the request described (`rankStreamResults`); an
 * older server sends none, and a client then ranks the streams itself.
 */
export type ResultStream = Stream & { halo?: SourceRank }

/** Response of GET /streams: playable streams per addon plus per-addon errors. */
export interface StreamsResult {
  results: Array<{ addon: AddonSource; streams: ResultStream[] }>
  errors: AddonError[]
}

/**
 * Response of GET /next-episode. `video` null = nothing follows (series over,
 * unknown episode, or the follower is unaired). `stream` null = no same-addon
 * bingeGroup match — the client should fall back to the stream picker.
 */
export interface NextEpisodeResult {
  video: MetaVideo | null
  stream: Stream | null
}

/** Response of GET /subtitles. `hashMatched` is true iff a videoHash was sent. */
export interface SubtitlesResult {
  results: Array<{ addon: AddonSource; subtitles: Subtitle[] }>
  errors: AddonError[]
  hashMatched: boolean
}

export interface WatchState {
  /** Meta id for movies, video id (e.g. "tt0944947:1:2") for episodes. */
  videoId: string
  /** Library item id this video belongs to. */
  itemId: string
  positionSec: number
  durationSec: number
  watched: boolean
  /** Denormalized display fields (per-row LWW like the rest of the state). */
  name?: string
  poster?: string
  /**
   * Set when the video was removed from the watch history: the row is then a
   * tombstone that forgets its progress, kept so the removal wins over stale
   * copies. Servers never return tombstones; playing the video again writes a
   * newer row without it.
   */
  removedAt?: number
  /** Client-set; the server keeps whichever write is newest (LWW). */
  updatedAt: number
}
