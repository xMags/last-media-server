import fs from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { ownerExists } from './admin/setup.js'
import { loadOrCreateSecret } from './auth/secret.js'
import { SetupCode } from './auth/setupCode.js'
import { loadEnv } from './config/env.js'
import type { AppDeps } from './context.js'
import { openDb } from './db/client.js'
import { createLogger } from './log.js'
import { VERSION } from './version.js'

function main(): void {
  const env = loadEnv()
  const log = createLogger(env.logLevel)
  fs.mkdirSync(env.configDir, { recursive: true })

  const database = openDb(path.join(env.configDir, 'lms.db'))
  const secret = loadOrCreateSecret(env.configDir)
  const deps: AppDeps = {
    db: database.db,
    env,
    secret,
    setupCode: new SetupCode(null),
    log,
    now: () => new Date(),
  }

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
  const server = serve({ fetch: app.fetch, hostname: env.host, port: env.port }, (info) => {
    log.info('Listening', { version: VERSION, address: `${info.address}:${info.port}`, config: env.configDir })
  })

  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('Shutting down', { signal })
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
