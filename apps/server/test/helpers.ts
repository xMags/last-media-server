import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createRequestListener } from '../src/app.js'
import { PasswordSignIn } from '../src/auth/passwordSignIn.js'
import { SetupCode } from '../src/auth/setupCode.js'
import type { Env } from '../src/config/env.js'
import type { AppDeps } from '../src/context.js'
import { openDb } from '../src/db/client.js'
import type { Prober } from '../src/library/probe.js'
import { MusicScanner, type TagReader } from '../src/library/music.js'
import { Scanner } from '../src/library/scanner.js'
import type { FetchLike, Resolve } from '../src/links/http.js'
import { LinkedServices } from '../src/links/service.js'
import { silentLogger } from '../src/log.js'
import { ArtworkCache } from '../src/metadata/artwork.js'
import { type StillMaker, VideoStills } from '../src/media/stills.js'
import { SignInService } from '../src/oidc/service.js'
import { OutsideAccess } from '../src/outside/service.js'
import { TunnelRunner } from '../src/outside/tunnel.js'
import { type MetadataProvider, noMetadata } from '../src/metadata/provider.js'
import { TmdbKey } from '../src/metadata/tmdbKey.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

/** Stands in for child_process.spawn in tunnel tests. */
export type TunnelSpawn = NonNullable<ConstructorParameters<typeof TunnelRunner>[0]['spawn']>

export const SETUP_CODE = 'ABCD2345'

/** Where every name leads in tests, unless a test looks names up itself. */
export const PUBLIC_ADDRESS = '93.184.216.34'

/** Test responses: JSON bodies are loosely typed, the assertions check their shape. */
export type TestResponse = Omit<Response, 'json'> & { json(): Promise<any> }

export function makeServer(opts: { now?: () => Date; metadata?: MetadataProvider; prober?: Prober; webDir?: string; tagReader?: TagReader; fetch?: FetchLike; outsideFetch?: typeof fetch; tmdbFetch?: typeof fetch; resolve?: Resolve; tunnelSpawn?: TunnelSpawn; stillMaker?: StillMaker } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-test-'))
  const mediaRoot = path.join(dir, 'media')
  fs.mkdirSync(mediaRoot)
  const database = openDb(path.join(dir, 'lms.db'))
  const now = opts.now ?? (() => new Date())
  const metadata = opts.metadata ?? noMetadata
  const artwork = new ArtworkCache(path.join(dir, 'artwork'), silentLogger, opts.fetch ?? (async () => new Response(null, { status: 404 })))
  const stills = new VideoStills(path.join(dir, 'stills'), silentLogger, opts.stillMaker ?? (async () => false))
  const scanner = new Scanner({ db: database.db, log: silentLogger, mediaRoot, prober: opts.prober ?? (async () => null), metadata, now, artwork, stills, music: new MusicScanner(database.db, silentLogger, now, opts.tagReader) })
  cleanups.push(() => {
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const env: Env = { configDir: dir, mediaRoot, host: '127.0.0.1', port: 0, logLevel: 'error' }
  const secret = Buffer.alloc(32, 7)
  const passwordSignIn = new PasswordSignIn(database.db)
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
    stills,
    tmdb: new TmdbKey({ db: database.db, secret, log: silentLogger, fetch: opts.tmdbFetch ?? (async () => { throw new Error('No TMDB in this test') }) }),
    links: new LinkedServices({ db: database.db, secret, log: silentLogger, now, fetch: opts.fetch, resolve: opts.resolve ?? (async () => [PUBLIC_ADDRESS]) }),
    passwordSignIn,
    oidc: new SignInService({ db: database.db, secret, configDir: dir, log: silentLogger, signIn: passwordSignIn }),
    outside: new OutsideAccess({
      db: database.db,
      secret,
      log: silentLogger,
      port: 4810,
      tunnel: new TunnelRunner({ binary: 'cloudflared-test', log: silentLogger, now, spawn: opts.tunnelSpawn, pollMs: 30, backoffMs: 40 }),
      fetch: opts.outsideFetch,
    }),
    onConfigChanged: () => {},
    webDir: opts.webDir ?? null,
  }
  const app = createApp(deps)
  cleanups.unshift(() => void deps.outside.shutdown())

  /** `peer` is the connecting address; tests come from this machine unless they say otherwise. */
  const request = async (pathname: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string>; peer?: string } = {}): Promise<TestResponse> => {
    const headers: Record<string, string> = { host: 'lms.test', ...init.headers }
    if (init.body !== undefined) headers['content-type'] ??= 'application/json'
    if (init.cookie) headers.cookie = init.cookie
    return app.request(`http://lms.test${pathname}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
    }, { incoming: { socket: { remoteAddress: init.peer ?? '127.0.0.1', remotePort: 50000, remoteFamily: 'IPv4' } } })
  }

  /** Claims the server and returns the owner's session cookie. */
  const claim = async (name = 'Dev', password = 'correct horse') => {
    const res = await request('/api/setup/claim', { body: { code: SETUP_CODE, name, password } })
    if (res.status !== 201) throw new Error(`claim failed: ${res.status} ${await res.text()}`)
    return sessionCookie(res)
  }

  /** Serves the whole server (sign-in service included) on a real local port; returns its origin. */
  const listen = async (): Promise<string> => {
    const server = http.createServer(createRequestListener(deps))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => {
      server.closeAllConnections()
      server.close()
    })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  return { app, deps, request, claim, listen }
}

export function sessionCookie(res: TestResponse): string {
  const header = res.headers.get('set-cookie') ?? ''
  const match = /lms_session=([^;]+)/.exec(header)
  if (!match) throw new Error(`no session cookie in: ${header}`)
  return `lms_session=${match[1]}`
}
