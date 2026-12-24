/** Thin client for the server's /api routes. Errors arrive as `{code, message}`. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Fired when a request finds the session gone, so the shell can show sign-in. */
export const SIGNED_OUT_EVENT = 'lms:signed-out'

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET')
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' || method === 'DELETE' ? {} : { 'content-type': 'application/json' },
      body: init.body !== undefined ? JSON.stringify(init.body) : method === 'POST' || method === 'PATCH' ? '{}' : undefined,
    })
  } catch {
    throw new ApiError(0, 'offline', "Can't reach the server.")
  }
  if (res.status === 204) return undefined as T
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    const err = (data ?? {}) as { code?: string; message?: string }
    if (res.status === 401 && err.code === 'signed_out') window.dispatchEvent(new Event(SIGNED_OUT_EVENT))
    throw new ApiError(res.status, err.code ?? 'error', err.message ?? "That didn't work. Try again.")
  }
  return data as T
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : "That didn't work. Try again.")

// Response shapes (mirrors the server's DTOs).

export interface Me { name: string; role: 'owner' | 'member' }

export interface ScanProgress { libraryId: string; libraryName: string; phase: 'files' | 'metadata'; done: number; total: number | null; startedAt: string }

export interface Library {
  id: string
  name: string
  kind: 'movies' | 'shows' | 'music'
  folders: string[]
  files: number
  bytes: number
  titles: number
  unmatched: number
  /** Other libraries that share a folder with this one. */
  overlaps: string[]
  lastScanAt: string | null
  lastScanError: string | null
  scan: ScanProgress | 'queued' | null
}

export interface Overview {
  version: string
  totals: { films: number; shows: number; episodes: number; albums: number; tracks: number; bytes: number; users: number; activeToday: number; attention: number }
  scan: { running: ScanProgress | null; queued: string[] }
  recent: Array<{ id: string; title: string; library: string; quality: string | null; bytes: number; addedAt: string }>
}

export interface AttentionItem {
  id: string
  path: string
  library: { id: string; name: string; kind: Library['kind'] }
  problem: string | null
  guess: { name: string; year: number | null; season: number | null; episode: number | null } | null
}

export interface MetaCandidate { imdbId: string; type: 'movie' | 'show'; name: string; year: number | null; poster: string | null }

export interface User {
  id: string
  name: string
  role: 'owner' | 'member'
  allLibraries: boolean
  libraryIds: string[]
  keyCount: number
  createdAt: string
  lastActiveAt: string | null
  /** Whether they have set a password through an invite (the owner always has one), and any open invite. */
  passwordSet: boolean
  inviteExpiresAt: string | null
}

export interface InviteInfo { serverName: string; name: string; hasPassword: boolean }

/** A signed-in person's own page (members reach only this). */
export interface MyPage {
  name: string
  role: 'owner' | 'member'
  serverName: string
  outsideUrl: string
  keys: AccessKey[]
  keyLimit: number
}

export interface LinkedService {
  id: string
  kind: 'addon' | 'provider'
  name: string
  address: string
  hasToken: boolean
  enabled: boolean
  position: number
  /** Add-ons: catalogues kept out of apps (off Halo's Home). */
  hideCatalogs: boolean
  /** Add-ons: videos and subtitles pass through this server, so apps never see the add-on's links. */
  relayed: boolean
  /** The logo to show: the owner's choice, else the add-on's own; null when there is neither. */
  logo: string | null
  customLogo: boolean
  /** Add-ons: what the manifest says about it; null for providers or before it was read. */
  addon: {
    version: string | null
    description: string | null
    logo: string | null
    types: string[]
    resources: string[]
    catalogs: Array<{ type: string; name: string }>
    configurable: boolean
  } | null
  status: 'online' | 'error' | 'paused' | 'unknown'
  lastError: string | null
  lastCheckAt: string | null
  createdAt: string
}

/** One service on its own page: an add-on with a settings page also gets that page's address. */
export interface LinkedServiceDetail extends LinkedService { configureUrl: string | null }

export type KeyApp = 'halo' | 'lmp' | 'subsonic' | 'any'

export interface AccessKey {
  id: string
  label: string
  app: KeyApp
  user: { id: string; name: string }
  last4: string
  createdAt: string
  lastUsedAt: string | null
}

export interface Settings {
  serverName: string
  outsideUrl: string
  watchFolders: boolean
  rescanHours: number
  metadataLanguage: string
  tmdbKey: 'none' | 'working' | 'refused'
  behindProxy: boolean
  outsideMode: OutsideMode
  port: number
  mediaRoot: string
}

export type OutsideMode = 'off' | 'tunnel' | 'proxy'

export interface OutsideView {
  mode: OutsideMode
  outsideUrl: string
  /** The checked address each way in keeps while another one is chosen. */
  saved: { tunnel: string; proxy: string }
  tunnel: {
    state: 'off' | 'starting' | 'connected' | 'retrying' | 'failed'
    error: string | null
    since: string | null
    tokenSet: boolean
    tunnelId: string | null
  }
  port: number
}

export type OutsideCheckResult = { ok: true; origin: string } | { ok: false; origin: string | null; reason: string; message: string }

/** What a folder holds, as the picker counts it. Counts are a lower bound when `complete` is false. */
export interface FolderCounts { videos: number; audio: number; episodes: number; bytes: number; complete: boolean }
export interface FolderOwner { id: string; name: string }
export interface BrowseFolder extends FolderCounts { name: string; path: string; hasFolders: boolean; library: FolderOwner | null; holds: string[] }
export interface Browse {
  root: string
  path: string
  parent: string | null
  crumbs: Array<{ name: string; path: string }>
  here: FolderCounts & { library: FolderOwner | null; holds: string[] }
  folders: BrowseFolder[]
}
