import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach } from 'vitest'
import { createApp } from '../src/app.js'
import { SetupCode } from '../src/auth/setupCode.js'
import { type SsoFetch, SsoService } from '../src/auth/sso.js'
import type { Env } from '../src/config/env.js'
import type { AppDeps } from '../src/context.js'
import { openDb } from '../src/db/client.js'
import type { Prober } from '../src/library/probe.js'
import { MusicScanner, type TagReader } from '../src/library/music.js'
import { Scanner } from '../src/library/scanner.js'
import type { FetchLike } from '../src/links/http.js'
import { LinkedServices } from '../src/links/service.js'
import { silentLogger } from '../src/log.js'
import { ArtworkCache } from '../src/metadata/artwork.js'
import { type MetadataProvider, noMetadata } from '../src/metadata/provider.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

export const SETUP_CODE = 'ABCD2345'

/** Test responses: JSON bodies are loosely typed, the assertions check their shape. */
export type TestResponse = Omit<Response, 'json'> & { json(): Promise<any> }

export function makeServer(opts: { now?: () => Date; metadata?: MetadataProvider; prober?: Prober; webDir?: string; tagReader?: TagReader; fetch?: FetchLike; ssoFetch?: SsoFetch } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-test-'))
  const mediaRoot = path.join(dir, 'media')
  fs.mkdirSync(mediaRoot)
  const database = openDb(path.join(dir, 'lms.db'))
  const now = opts.now ?? (() => new Date())
  const metadata = opts.metadata ?? noMetadata
  const artwork = new ArtworkCache(path.join(dir, 'artwork'), silentLogger, opts.fetch ?? (async () => new Response(null, { status: 404 })))
  const scanner = new Scanner({ db: database.db, log: silentLogger, prober: opts.prober ?? (async () => null), metadata, now, artwork, music: new MusicScanner(database.db, silentLogger, now, opts.tagReader) })
  cleanups.push(() => {
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const env: Env = { configDir: dir, mediaRoot, host: '127.0.0.1', port: 0, logLevel: 'error' }
  const secret = Buffer.alloc(32, 7)
  const deps: AppDeps = {
    db: database.db,
    env,
    secret,
    setupCode: new SetupCode(SETUP_CODE),
    log: silentLogger,
    now,
    scanner,
    metadata,
    artwork,
    links: new LinkedServices({ db: database.db, secret, log: silentLogger, now, fetch: opts.fetch }),
    sso: new SsoService({ db: database.db, secret, log: silentLogger, fetch: opts.ssoFetch }),
    onConfigChanged: () => {},
    webDir: opts.webDir ?? null,
  }
  const app = createApp(deps)

  const request = async (pathname: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}): Promise<TestResponse> => {
    const headers: Record<string, string> = { host: 'lms.test', ...init.headers }
    if (init.body !== undefined) headers['content-type'] ??= 'application/json'
    if (init.cookie) headers.cookie = init.cookie
    return app.request(`http://lms.test${pathname}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
    })
  }

  /** Claims the server and returns the owner's session cookie. */
  const claim = async (name = 'Dev', password = 'correct horse') => {
    const res = await request('/api/setup/claim', { body: { code: SETUP_CODE, name, password } })
    if (res.status !== 201) throw new Error(`claim failed: ${res.status} ${await res.text()}`)
    return sessionCookie(res)
  }

  return { app, deps, request, claim }
}

export function sessionCookie(res: TestResponse): string {
  const header = res.headers.get('set-cookie') ?? ''
  const match = /lms_session=([^;]+)/.exec(header)
  if (!match) throw new Error(`no session cookie in: ${header}`)
  return `lms_session=${match[1]}`
}
