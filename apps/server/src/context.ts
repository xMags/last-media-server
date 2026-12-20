import type { Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { SetupCode } from './auth/setupCode.js'
import type { UserRow } from './auth/sessions.js'
import type { Env } from './config/env.js'
import type { Db } from './db/client.js'
import type { Scanner } from './library/scanner.js'
import type { LinkedServices } from './links/service.js'
import type { Logger } from './log.js'
import type { MetadataProvider } from './metadata/provider.js'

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
  /** Other servers the owner linked; their results are merged into ours. */
  links: LinkedServices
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

/** The peer address of the connection. Behind a reverse proxy this is the proxy. */
export function clientIp(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    return 'unknown'
  }
}
