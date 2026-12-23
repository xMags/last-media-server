import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createRequestListener } from './app.js'
import { safeFetch } from './halo/core/safeFetch.js'
import { ownerExists } from './admin/setup.js'
import { loadOrCreateSecret } from './auth/secret.js'
import { SetupCode } from './auth/setupCode.js'
import { PasswordSignIn } from './auth/passwordSignIn.js'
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
import { OutsideAccess } from './outside/service.js'
import { TunnelRunner } from './outside/tunnel.js'
import { ArtworkCache } from './metadata/artwork.js'
import { createFfmpegStillMaker, VideoStills } from './media/stills.js'
import { createCinemeta } from './metadata/cinemeta.js'
import { TmdbKey } from './metadata/tmdbKey.js'
import { createLogger } from './log.js'
import { SignInService } from './oidc/service.js'
import { VERSION } from './version.js'

const CLOUDFLARED = '/usr/local/bin/cloudflared'

function main(): void {
  const env = loadEnv()
  const log = createLogger(env.logLevel)
  fs.mkdirSync(env.configDir, { recursive: true })

  const database = openDb(path.join(env.configDir, 'lms.db'))
  const secret = loadOrCreateSecret(env.configDir)
  const now = () => new Date()
  const passwordSignIn = new PasswordSignIn(database.db)
  const metadata = createCinemeta(log)
  const artwork = new ArtworkCache(path.join(env.configDir, 'artwork'), log)
  const stills = new VideoStills(path.join(env.configDir, 'stills'), log, createFfmpegStillMaker(log))
  const scanner = new Scanner({ db: database.db, log, mediaRoot: env.mediaRoot, prober: createFfprobe(), metadata, now, artwork, stills, music: new MusicScanner(database.db, log, now) })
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
    stills,
    tmdb: new TmdbKey({ db: database.db, secret, log, fetch: safeFetch }),
    links: new LinkedServices({ db: database.db, secret, log, now }),
    passwordSignIn,
    oidc: new SignInService({ db: database.db, secret, configDir: env.configDir, log, signIn: passwordSignIn }),
    outside: new OutsideAccess({
      db: database.db,
      secret,
      log,
      port: env.port,
      // The Docker image ships cloudflared here; anywhere else it's looked up on PATH.
      tunnel: new TunnelRunner({ binary: fs.existsSync(CLOUDFLARED) ? CLOUDFLARED : 'cloudflared', log, now }),
    }),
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
  void deps.links.fillManifests({ all: true })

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

  scheduler.start()
  deps.outside.resume()
  const server = http.createServer(createRequestListener(deps))
  server.listen(env.port, env.host, () => {
    log.info('Listening', { version: VERSION, address: `${env.host}:${env.port}`, config: env.configDir })
  })

  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('Shutting down', { signal })
    scheduler.stop()
    void deps.outside.shutdown()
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
