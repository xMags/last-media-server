import type { Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { SetupCode } from './auth/setupCode.js'
import { trustsProxy } from './config/settings.js'
import { clientAddress, isPrivateAddress } from './http/clientAddress.js'
import type { UserRow } from './auth/sessions.js'
import type { Env } from './config/env.js'
import type { Db } from './db/client.js'
import type { Scanner } from './library/scanner.js'
import type { LinkedServices } from './links/service.js'
import type { Logger } from './log.js'
import type { ArtworkCache } from './metadata/artwork.js'
import type { VideoStills } from './media/stills.js'
import type { MetadataProvider } from './metadata/provider.js'
import type { TmdbKey } from './metadata/tmdbKey.js'
import type { PasswordSignIn } from './auth/passwordSignIn.js'
import type { SignInService } from './oidc/service.js'
import type { OutsideAccess } from './outside/service.js'

/** Everything the HTTP layer needs, passed in explicitly so tests can build their own. */
export interface AppDeps {
  db: Db
  env: Env
  secret: Buffer
  setupCode: SetupCode
  log: Logger
  now: () => Date
  scanner: Scanner
  metadata: MetadataProvider
  /** The owner's TMDB key, for people search and link lookups in Halo. */
  tmdb: TmdbKey
  /** Local copies of catalogue artwork in the config folder. */
  artwork: ArtworkCache
  /** Pictures from the video itself for titles without catalogue artwork. */
  stills: VideoStills
  /** Other servers the owner linked; their results are merged into ours. */
  links: LinkedServices
  /** Name and password checks with their guessing limits, shared by the console and the sign-in page. */
  passwordSignIn: PasswordSignIn
  /** The built-in sign-in service apps use (OpenID Connect, under /oidc). */
  oidc: SignInService
  /** How the server is reached from outside: the built-in tunnel or the owner's proxy, and the address check. */
  outside: OutsideAccess
  /** Folder with the built admin console, or null to serve the API alone. */
  webDir: string | null
  /** Called after libraries or settings change, so folder watching can follow. */
  onConfigChanged: () => void
}

export interface AppEnv {
  Variables: {
    user: UserRow
    sessionId: string
  }
}

/** The address of whatever connected to us: the client, or the owner's proxy or tunnel. */
function peerAddress(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    // Not a real socket; keep 'unknown'.
    return 'unknown'
  }
}

/** Where the request came from: the connection's address, or the proxy's report of it when the owner says there is one. */
export function clientIp(c: Context, deps: Pick<AppDeps, 'db'>): string {
  return clientAddress(peerAddress(c), c.req.header('x-forwarded-for'), trustsProxy(deps.db))
}

/**
 * Whether this request's X-Forwarded-Host and -Proto count: the owner says a proxy
 * or tunnel sits in front, and the request came through it (a home-network peer),
 * not straight from the internet. The same rule as clientIp.
 */
export function forwardedTrusted(c: Context, deps: Pick<AppDeps, 'db'>): boolean {
  return trustsProxy(deps.db) && isPrivateAddress(peerAddress(c))
}
