import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkOrigin, checkProof, normalizeOrigin } from '../src/outside/check.js'
import { TunnelRunner, explainTunnelError, parseTunnelToken } from '../src/outside/tunnel.js'
import { silentLogger } from '../src/log.js'
import { setSettings } from '../src/config/settings.js'
import { type TunnelSpawn, makeServer } from './helpers.js'

const TUNNEL_ID = '6ff42ae2-765d-4adf-8112-31c55c1551ef'
const tokenFor = (secret = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3JldA==', id = TUNNEL_ID) =>
  Buffer.from(JSON.stringify({ a: '0123456789abcdef0123456789abcdef', t: id, s: secret })).toString('base64')
const TOKEN = tokenFor()

/**
 * A stand-in for cloudflared: serves /ready on the --metrics port, or with
 * TUNNEL_TOKEN "bad" prints the error cloudflared prints and exits.
 */
const STUB = `
const http = require('node:http')
const fs = require('node:fs')
const args = process.argv.slice(2)
if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, 'start\\n')
const metrics = args[args.indexOf('--metrics') + 1]
const port = Number(metrics.split(':')[1])
if (Buffer.from(process.env.TUNNEL_TOKEN, 'base64').toString().includes('"s":"bad"')) {
  console.error('2026-12-21T00:00:00Z ERR Couldn\\'t start tunnel error="Unauthorized: Invalid tunnel secret"')
  process.exit(1)
}
http.createServer((req, res) => { res.statusCode = req.url === '/ready' ? 200 : 404; res.end('{}') }).listen(port, '127.0.0.1')
process.on('SIGTERM', () => process.exit(0))
`

function stubSpawn(): { spawnFn: TunnelSpawn; log: string; starts: () => number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-tunnel-'))
  const script = path.join(dir, 'cloudflared.cjs')
  const log = path.join(dir, 'starts.log')
  fs.writeFileSync(script, STUB)
  const spawnFn = ((_bin: string, args: readonly string[], opts: Parameters<typeof spawn>[2]) =>
    spawn(process.execPath, [script, ...args], { ...opts, env: { ...opts?.env, STUB_LOG: log } })) as unknown as TunnelSpawn
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0)
  return { spawnFn, log, starts }
}

async function until(cond: () => boolean, ms = 5_000) {
  for (let t = 0; t < ms; t += 20) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out')
}

describe('tunnel tokens', () => {
  it('finds the token on its own or inside the command Cloudflare shows', () => {
    expect(parseTunnelToken(TOKEN)).toEqual({ token: TOKEN, tunnelId: TUNNEL_ID })
    expect(parseTunnelToken(`sudo cloudflared service install ${TOKEN}`)?.tunnelId).toBe(TUNNEL_ID)
    expect(parseTunnelToken(`docker run cloudflare/cloudflared:latest tunnel --no-autoupdate run --token ${TOKEN}`)?.token).toBe(TOKEN)
    expect(parseTunnelToken('eyJhbGciOiJIUzI1NiJ9.not-a-tunnel-token-at-all-just-something-else')).toBeNull()
    expect(parseTunnelToken(tokenFor('x', 'not-a-uuid'))).toBeNull()
    expect(parseTunnelToken('')).toBeNull()
  })

  it("explains cloudflared's errors in plain words", () => {
    expect(explainTunnelError('ERR Unauthorized: Invalid tunnel secret')).toMatch(/refused this token/)
    expect(explainTunnelError('ERR dial tcp: lookup region1.v2.argotunnel.com: no such host')).toMatch(/can't reach Cloudflare/)
    expect(explainTunnelError('ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0')).toMatch(/refused this token/)
    expect(explainTunnelError('ERR Failed to dial a quic connection error="timeout"')).toMatch(/can't reach Cloudflare/)
    expect(explainTunnelError('ERR something new')).toMatch(/stopped unexpectedly/)
  })
})

describe('the tunnel runner', () => {
  it('connects, and stops when asked', async () => {
    const stub = stubSpawn()
    const runner = new TunnelRunner({ binary: 'x', log: silentLogger, now: () => new Date(), spawn: stub.spawnFn, pollMs: 20, backoffMs: 20 })
    runner.start(TOKEN)
    expect(runner.status().state).toBe('starting')
    await until(() => runner.status().state === 'connected')
    // Starting again with the same token keeps the running tunnel.
    runner.start(TOKEN)
    await runner.stop()
    expect(runner.status()).toMatchObject({ state: 'off', error: null })
    expect(stub.starts()).toBe(1)
  })

  it('keeps retrying a refused token, with the reason', async () => {
    const stub = stubSpawn()
    const runner = new TunnelRunner({ binary: 'x', log: silentLogger, now: () => new Date(), spawn: stub.spawnFn, pollMs: 20, backoffMs: 20 })
    runner.start(tokenFor('bad'))
    await until(() => stub.starts() >= 2)
    expect(runner.status()).toMatchObject({ state: 'retrying', error: expect.stringMatching(/refused this token/) })
    // A new token replaces the bad one at once.
    runner.start(TOKEN)
    await until(() => runner.status().state === 'connected')
    await runner.stop()
  })

  it('says so when the program is missing, without retrying', async () => {
    const runner = new TunnelRunner({ binary: path.join(os.tmpdir(), 'no-such-cloudflared'), log: silentLogger, now: () => new Date(), pollMs: 20, backoffMs: 20 })
    runner.start(TOKEN)
    await until(() => runner.status().state === 'failed')
    expect(runner.status().error).toMatch(/isn't part of this install/)
  })
})

describe('the address check', () => {
  const secret = Buffer.alloc(32, 7)
  const answer = (proof: (nonce: string) => unknown) => (async (input: string | URL | Request) => {
    const nonce = String(input).split('/').pop()!
    return Response.json({ proof: proof(nonce) })
  }) as typeof fetch
  const throwing = (code: string) => (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
  }) as typeof fetch
  const status = (code: number, body = '', headers: Record<string, string> = {}) => (async () => new Response(body, { status: code, headers })) as typeof fetch

  it('accepts a domain typed with or without a scheme or path', () => {
    expect(normalizeOrigin('media.example.com')).toBe('https://media.example.com')
    expect(normalizeOrigin('https://Media.Example.com./halo?x=1')).toBe('https://media.example.com')
    expect(normalizeOrigin('http://media.example.com:8080')).toBe('http://media.example.com:8080')
    for (const bad of ['', 'localhost', 'ftp://x.example.com', 'https://u:p@x.example.com', 'not a url at all']) expect(normalizeOrigin(bad)).toBeNull()
  })

  it('passes only when the answer is signed with this server secret', async () => {
    expect(await checkOrigin('media.example.com', secret, answer((n) => checkProof(secret, n)))).toEqual({ ok: true, origin: 'https://media.example.com' })
    expect(await checkOrigin('media.example.com', secret, answer((n) => checkProof(Buffer.alloc(32, 8), n)))).toMatchObject({ ok: false, reason: 'other_server' })
    expect(await checkOrigin('media.example.com', secret, answer(() => 42))).toMatchObject({ ok: false, reason: 'other_server' })
    expect(await checkOrigin('media.example.com', secret, status(200, '<html>'))).toMatchObject({ ok: false, reason: 'other_server' })
  })

  it('says why it failed', async () => {
    const reason = async (f: typeof fetch, input = 'media.example.com') => ((await checkOrigin(input, secret, f, 1000, 4810)) as { reason: string }).reason
    expect(await reason(status(200), 'nope')).toBe('address')
    expect(await reason(throwing('ENOTFOUND'))).toBe('dns')
    expect(await reason(throwing('ECONNREFUSED'))).toBe('unreachable')
    expect(await reason(throwing('UND_ERR_CONNECT_TIMEOUT'))).toBe('unreachable')
    expect(await reason(throwing('CERT_HAS_EXPIRED'))).toBe('tls')
    expect(await reason(throwing('ERR_TLS_CERT_ALTNAME_INVALID'))).toBe('tls')
    expect(await reason(status(530, 'error code: 1033'))).toBe('tunnel_down')
    expect(await reason(status(530, 'origin unreachable'))).toBe('hostname_not_routed')
    expect(await reason(status(404, 'not found', { server: 'cloudflare' }))).toBe('hostname_not_routed')
    expect(await reason(status(502))).toBe('proxy_error')
    expect(await reason(status(301, '', { location: 'https://elsewhere.test/' }))).toBe('redirect')
    const routed = await checkOrigin('media.example.com', secret, status(530, 'no route'), 1000, 4999)
    expect((routed as { message: string }).message).toContain('http://localhost:4999')
  })
})

describe('outside access in the console', () => {
  /** A fetch that sends the check to this test server, as the internet would. */
  const loopback = (getServer: () => ReturnType<typeof makeServer>) =>
    (async (input: string | URL | Request) => getServer().request(new URL(String(input)).pathname)) as unknown as typeof fetch

  async function setup(stub = stubSpawn()) {
    let server: ReturnType<typeof makeServer> | undefined
    const s = makeServer({ outsideFetch: loopback(() => server!), tunnelSpawn: stub.spawnFn })
    server = s
    const cookie = await s.claim()
    const call = async (p: string, method = 'GET', body?: unknown) => s.request(`/api/outside${p}`, { method, body, cookie })
    return { s, cookie, call, stub }
  }

  it('is for the owner only', async () => {
    const s = makeServer()
    expect((await s.request('/api/outside')).status).toBe(401)
  })

  it('runs the tunnel from a pasted command and never sends the token back', async () => {
    const { call, s, cookie } = await setup()
    expect(await (await call('')).json()).toMatchObject({ mode: 'off', outsideUrl: '', tunnel: { state: 'off', tokenSet: false, tunnelId: null }, port: 4810 })
    const junk = await call('/tunnel', 'PUT', { token: 'hello' })
    expect(junk.status).toBe(400)
    expect((await junk.json()).message).toMatch(/isn't a tunnel token/)

    const saved = await (await call('/tunnel', 'PUT', { token: `cloudflared service install ${TOKEN}` })).json()
    expect(saved).toMatchObject({ mode: 'tunnel', tunnel: { tokenSet: true, tunnelId: TUNNEL_ID } })
    for (const res of [saved, await (await call('')).json(), await (await s.request('/api/settings', { cookie })).json()]) {
      expect(JSON.stringify(res)).not.toContain(TOKEN)
    }
    for (let i = 0; i < 100 && (await (await call('')).json()).tunnel.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 30))
    expect((await (await call('')).json()).tunnel.state).toBe('connected')

    const removed = await (await call('/tunnel', 'DELETE')).json()
    expect(removed).toMatchObject({ mode: 'off', tunnel: { state: 'off', tokenSet: false } })
  })

  it('saves an address only once it proves it reaches this server', async () => {
    const { call, s } = await setup()
    expect((await call('/check', 'POST', { address: 'media.example.com' })).status).toBe(400)
    await call('/mode', 'PUT', { mode: 'proxy' })
    const { result, view } = await (await call('/check', 'POST', { address: 'Media.Example.com/halo' })).json()
    expect(result).toEqual({ ok: true, origin: 'https://media.example.com' })
    expect(view.outsideUrl).toBe('https://media.example.com')
    // The public answer is plain, uncached, and refuses odd nonces.
    const nonce = 'abcdefghijklmnopqrstuvwxyz'
    const res = await s.request(`/outside-check/${nonce}`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ proof: checkProof(Buffer.alloc(32, 7), nonce) })
    expect((await s.request('/outside-check/short')).status).toBe(404)
    // Turning outside access off stops handing the address out, but the proxy keeps it for later.
    expect(await (await call('/mode', 'PUT', { mode: 'off' })).json()).toMatchObject({ mode: 'off', outsideUrl: '', saved: { proxy: 'https://media.example.com' } })
    expect(await (await call('/mode', 'PUT', { mode: 'proxy' })).json()).toMatchObject({ mode: 'proxy', outsideUrl: 'https://media.example.com' })
  })

  it('pauses the way in it switches away from, keeping its tunnel and address', async () => {
    const { call } = await setup()
    await call('/tunnel', 'PUT', { token: TOKEN })
    await call('/check', 'POST', { address: 'tunnel.example.com' })
    for (let i = 0; i < 100 && (await (await call('')).json()).tunnel.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 30))

    const proxy = await (await call('/mode', 'PUT', { mode: 'proxy' })).json()
    expect(proxy).toMatchObject({ mode: 'proxy', outsideUrl: '', saved: { tunnel: 'https://tunnel.example.com' }, tunnel: { state: 'off', tokenSet: true, tunnelId: TUNNEL_ID } })
    await call('/check', 'POST', { address: 'proxy.example.com' })

    const back = await (await call('/mode', 'PUT', { mode: 'tunnel' })).json()
    expect(back).toMatchObject({ mode: 'tunnel', outsideUrl: 'https://tunnel.example.com', saved: { proxy: 'https://proxy.example.com' }, tunnel: { tokenSet: true } })
    for (let i = 0; i < 100 && (await (await call('')).json()).tunnel.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 30))
    expect((await (await call('')).json()).tunnel.state).toBe('connected')
    expect(await (await call('/mode', 'PUT', { mode: 'proxy' })).json()).toMatchObject({ outsideUrl: 'https://proxy.example.com' })

    // Removing the tunnel forgets its address with it.
    expect(await (await call('/tunnel', 'DELETE')).json()).toMatchObject({ mode: 'proxy', saved: { tunnel: '' }, tunnel: { tokenSet: false } })
  })

  it('keeps a failed address out', async () => {
    const s = makeServer({ outsideFetch: (async () => new Response('', { status: 502 })) as typeof fetch })
    const cookie = await s.claim()
    await s.request('/api/outside/mode', { method: 'PUT', body: { mode: 'proxy' }, cookie })
    const { result, view } = await (await s.request('/api/outside/check', { body: { address: 'media.example.com' }, cookie })).json()
    expect(result).toMatchObject({ ok: false, reason: 'proxy_error' })
    expect(view.outsideUrl).toBe('')
  })

  it('treats a server set up with an address and no mode as behind its own proxy', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    // Older servers kept the address as a plain setting; the settings form no longer takes it.
    expect((await s.request('/api/settings', { method: 'PATCH', body: { outsideUrl: 'https://old.example.com' }, cookie })).status).toBe(400)
    setSettings(s.deps.db, { outsideUrl: 'https://old.example.com' })
    s.deps.outside.resume()
    expect(await (await s.request('/api/outside', { cookie })).json()).toMatchObject({ mode: 'proxy', outsideUrl: 'https://old.example.com' })
  })
})
