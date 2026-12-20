import fs from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { ownerExists } from './admin/setup.js'
import { loadOrCreateSecret } from './auth/secret.js'
import { SetupCode } from './auth/setupCode.js'
import { SsoService } from './auth/sso.js'
import { loadEnv } from './config/env.js'
import type { AppDeps } from './context.js'
import { openDb } from './db/client.js'
import { findWebDir } from './http/static.js'
import { createFfprobe } from './library/probe.js'
import { MusicScanner } from './library/music.js'
import { Scanner } from './library/scanner.js'
import { ScanScheduler } from './library/scheduler.js'
import { addDefaultAddons } from './links/defaults.js'
import { LinkedServices } from './links/service.js'
import { ArtworkCache } from './metadata/artwork.js'
import { createCinemeta } from './metadata/cinemeta.js'
import { createLogger } from './log.js'
import { VERSION } from './version.js'

function main(): void {
  const env = loadEnv()
  const log = createLogger(env.logLevel)
  fs.mkdirSync(env.configDir, { recursive: true })

  const database = openDb(path.join(env.configDir, 'lms.db'))
  const secret = loadOrCreateSecret(env.configDir)
  const now = () => new Date()
  const metadata = createCinemeta(log)
  const artwork = new ArtworkCache(path.join(env.configDir, 'artwork'), log)
  const scanner = new Scanner({ db: database.db, log, prober: createFfprobe(), metadata, now, artwork, music: new MusicScanner(database.db, log, now) })
  const deps: AppDeps = {
    db: database.db,
    env,
    secret,
    setupCode: new SetupCode(null),
    log,
    now,
    scanner,
    metadata,
    artwork,
    links: new LinkedServices({ db: database.db, secret, log, now }),
    sso: new SsoService({ db: database.db, secret, log }),
    onConfigChanged: () => scheduler.refresh(),
    // Docker copies the console next to the server; in a checkout it sits in apps/web.
    webDir: findWebDir([
      process.env.LMS_WEB_DIR,
      path.resolve(import.meta.dirname, '../public'),
      path.resolve(import.meta.dirname, '../../web/dist'),
    ]),
  }
  const scheduler = new ScanScheduler(database.db, scanner, log, now)

  const added = addDefaultAddons(database.db, now())
  if (added) log.info('Added the default add-ons', { count: added })
  void deps.links.fillManifests()

  if (!ownerExists(deps)) {
    deps.setupCode = new SetupCode()
    log.raw([
      '',
      '  Last Media Server is ready to set up.',
      `  Open http://<this server>:${env.port} and enter this setup code:`,
      '',
      `      ${deps.setupCode.display}`,
      '',
      '  The code changes each time the server starts, until setup is done.',
      '',
    ])
  }

  const app = createApp(deps)
  scheduler.start()
  const server = serve({ fetch: app.fetch, hostname: env.host, port: env.port }, (info) => {
    log.info('Listening', { version: VERSION, address: `${info.address}:${info.port}`, config: env.configDir })
  })

  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('Shutting down', { signal })
    scheduler.stop()
    server.close(() => {
      database.close()
      process.exit(0)
    })
    // Don't hang on keep-alive connections forever.
    setTimeout(() => {
      database.close()
      process.exit(0)
    }, 5000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main()
