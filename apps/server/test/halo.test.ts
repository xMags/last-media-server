import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { setSettings } from '../src/config/settings.js'
import { accessKeys, linkedServices, users } from '../src/db/schema.js'
import { haloRoutes } from '../src/halo/routes.js'
import { HALO_CLIENT_ID } from '../src/oidc/service.js'
import { setupLibraries, writeFile } from './fixtures.js'
import type { TestResponse } from './helpers.js'

const CINEMETA_MANIFEST = {
  id: 'com.linvo.cinemeta',
  version: '3.0.0',
  name: 'Cinemeta',
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  resources: ['catalog', 'meta'],
  catalogs: [{ type: 'movie', id: 'top', name: 'Popular' }],
}
const LINKED_STREAMS = {
  id: 'org.example.streams',
  version: '1.0.0',
  name: 'Example Streams',
  types: ['movie'],
  idPrefixes: ['tt'],
  resources: ['stream'],
  catalogs: [],
}

async function setup(opts: Parameters<typeof setupLibraries>[0] = {}) {
  const ctx = await setupLibraries(opts)
  const { s, cookie } = ctx
  const db = s.deps.db
  const member = await (await s.request('/api/users', { body: { name: 'Riya' }, cookie })).json()
  const memberRow = db.select().from(users).where(eq(users.publicId, member.id)).get()!

  const now = new Date()
  db.insert(linkedServices).values([
    { publicId: 'L1nkCinemeta0001', kind: 'addon', name: 'Cinemeta', url: 'https://cinemeta.test', manifest: JSON.stringify(CINEMETA_MANIFEST), createdAt: now },
    { publicId: 'L1nkStreams00002', kind: 'addon', name: 'Example Streams', url: 'https://streams.test/key=owner-secret', manifest: JSON.stringify(LINKED_STREAMS), createdAt: new Date(now.getTime() + 1) },
  ]).run()

  /** An access token as the sign-in service issues it to Halo after a sign-in (oidc.test.ts runs the real flow). */
  const provider = s.deps.oidc.providerFor('http://lms.test')
  const token = async (opts: { accountId?: string; clientId?: string; expiresIn?: number } = {}) => {
    const client = (await provider.Client.find(opts.clientId ?? HALO_CLIENT_ID))!
    const accountId = opts.accountId ?? member.id
    const grant = new provider.Grant({ accountId, clientId: client.clientId })
    grant.addOIDCScope('openid profile')
    const at = new provider.AccessToken({ accountId, client, grantId: await grant.save(), scope: 'openid profile', gty: 'authorization_code' })
    // The library's ttl override for one token; not in its type declarations.
    if (opts.expiresIn !== undefined) (at as unknown as { expiresIn: number }).expiresIn = opts.expiresIn
    return at.save()
  }

  const linkAsked: string[] = []
  const linkFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    linkAsked.push(url)
    if (url.startsWith('https://streams.test/key=owner-secret/stream/movie/tt1111111')) {
      return Response.json({ streams: [{ url: 'https://cdn.test/harbour-1080p.mkv', name: '1080p', behaviorHints: { filename: 'The.Long.Harbour.2019.1080p.mkv', videoSize: 2_000_000_000 } }] })
    }
    if (url.startsWith('https://cinemeta.test/meta/movie/tt1111111')) return Response.json({ meta: { id: 'tt1111111', type: 'movie', name: 'The Long Harbour', runtime: '100 min' } })
    if (url.startsWith('https://cinemeta.test/meta/series/tt2222222')) {
      const videos = [8, 9].map((episode) => ({ id: `tt2222222:2:${episode}`, title: `Ep ${episode}`, season: 2, episode }))
      return Response.json({ meta: { id: 'tt2222222', type: 'series', name: 'Northbound', videos } })
    }
    return Response.json({}, { status: 404 })
  }) as typeof fetch
  const memberAsked: string[] = []
  const memberFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    memberAsked.push(url)
    if (url === 'https://mine.test/manifest.json') return Response.json({ ...LINKED_STREAMS, id: 'org.mine', name: 'Mine' })
    if (url === 'https://streams.test/key=owner-secret/manifest.json') return Response.json(LINKED_STREAMS)
    return new Response('no', { status: 404 })
  }) as typeof fetch

  const halo = new Hono().route('/halo', haloRoutes(s.deps, { linkFetch, memberFetch }))
  const call = async (path: string, init: { bearer?: string; method?: string; body?: unknown; headers?: Record<string, string>; peer?: string } = {}): Promise<TestResponse> =>
    halo.request(`http://lms.test/halo${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'PUT'),
      headers: { host: 'lms.test', ...init.headers, ...(init.bearer && { authorization: `Bearer ${init.bearer}` }), ...(init.body !== undefined && { 'content-type': 'application/json' }) },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    }, { incoming: { socket: { remoteAddress: init.peer ?? '127.0.0.1', remotePort: 50000, remoteFamily: 'IPv4' } } })
  return { ...ctx, db, member, memberRow, token, call, linkAsked, memberAsked }
}

describe('Halo account API', () => {
  it('tells Halo to sign in with this server, on the address it used', async () => {
    const { db, call } = await setup()
    expect(await (await call('/auth/config')).json()).toEqual({ mode: 'oidc', issuer: 'http://lms.test/oidc', clientId: 'halo', scopes: ['openid', 'profile', 'offline_access'], deviceSignIn: true })
    // Forwarded headers count only when the owner says a proxy sits in front.
    const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'media.example.com' }
    expect((await (await call('/auth/config', { headers: forwarded })).json()).issuer).toBe('http://lms.test/oidc')
    setSettings(db, { behindProxy: true })
    expect((await (await call('/auth/config', { headers: forwarded })).json()).issuer).toBe('https://media.example.com/oidc')
    // Even then, not from a client that reached the server directly from the internet.
    expect((await (await call('/auth/config', { headers: forwarded, peer: '203.0.113.9' })).json()).issuer).toBe('http://lms.test/oidc')
    expect((await call('/health')).status).toBe(200)
  })

  it('lets in people with a token the sign-in service gave Halo, and nobody else', async () => {
    const { s, db, call, token, member, cookie } = await setup()
    const me = await call('/auth/me', { bearer: await token() })
    expect(me.status).toBe(200)
    expect(await me.json()).toEqual({ id: member.id, username: 'Riya', isAdmin: false, createdAt: expect.any(Number) })

    const owner = db.select().from(users).where(eq(users.role, 'owner')).get()!
    expect(await (await call('/auth/me', { bearer: await token({ accountId: owner.publicId }) })).json()).toMatchObject({ id: owner.publicId, username: owner.name })

    expect((await call('/auth/me')).status).toBe(401)
    expect((await call('/auth/me', { bearer: 'not-a-token' })).status).toBe(401)
    expect((await call('/auth/me', { bearer: 'x'.repeat(2000) })).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({ accountId: 'NoSuchPerson0000' }) })).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({ expiresIn: -60 }) })).status).toBe(401)

    // Removing a person ends their Halo sign-in at once.
    const bearer = await token()
    expect((await s.request(`/api/users/${member.id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect((await call('/auth/me', { bearer })).status).toBe(401)
  })

  it('lists the server files and the linked add-ons for everyone, without their addresses', async () => {
    const { call, token, db, memberRow } = await setup()
    const bearer = await token()
    const { global, user } = await (await call('/addons', { bearer })).json()
    expect(global.map((a: { id: string }) => a.id)).toEqual(['lms-files', 'L1nkCinemeta0001', 'L1nkStreams00002'])
    expect(global.every((a: object) => !('transportUrl' in a))).toBe(true)
    expect(JSON.stringify(global)).not.toContain('owner-secret')
    // The files add-on claims only its own ids for details, so a catalogue describes the rest.
    const files = global[0].manifest
    expect(files.resources.find((r: { name: string }) => r.name === 'meta').idPrefixes).toEqual(['lms:'])
    expect(files.catalogs.map((c: { id: string }) => c.id).every((id: string) => id.startsWith('lib-'))).toBe(true)
    expect(user).toEqual([])
    // A key for the member's links was made once, and is listed with their keys.
    await call('/addons', { bearer })
    const keys = db.select().from(accessKeys).where(eq(accessKeys.userId, memberRow.id)).all()
    expect(keys.map((k) => [k.label, k.app])).toEqual([['Halo sign-in', 'halo']])
  })

  it('ends its key when the password changes, and keeps saved posters working', async () => {
    const { s, call, token, cookie, member, memberRow, movies, db } = await setup()
    const setPassword = async (password: string) => {
      const { token: invite } = await (await s.request(`/api/users/${member.id}/invite`, { method: 'POST', body: {}, cookie })).json()
      expect((await s.request(`/api/invite/${invite}`, { body: { password } })).status).toBe(200)
    }
    const haloKeys = () => db.select().from(accessKeys).where(eq(accessKeys.userId, memberRow.id)).all().map((k) => k.publicId)

    const before = await token()
    const { metas } = await (await call(`/catalog?addon=lms-files&type=movie&id=lib-${movies.id}`, { bearer: before })).json()
    expect(JSON.stringify(metas)).not.toContain('lms_')
    const { id, name, poster } = metas.find((m: { id: string }) => m.id.startsWith('lms:'))
    const elsewhere = `https://other.test/addon/some-key/art/0000000000000000/poster.jpg`
    const saved = { type: 'movie', addedAt: 1, updatedAt: 1 }
    await call('/library', { bearer: before, body: [{ ...saved, id, name, poster }, { ...saved, id: 'lms:elsewhere', name: 'Elsewhere', poster: elsewhere }] })
    await call('/watch-state', { bearer: before, body: [{ videoId: id, itemId: id, positionSec: 5, durationSec: 60, watched: false, poster, updatedAt: 1 }] })
    const [oldKey] = haloKeys()

    await setPassword('maya password')
    expect(haloKeys()).toEqual([])
    expect((await s.request(new URL(poster).pathname)).status).toBe(401)

    const after = await token()
    const library = await (await call('/library', { bearer: after })).json()
    const posterOf = (itemId: string) => library.find((i: { id: string }) => i.id === itemId).poster
    const [newKey] = haloKeys()
    expect(newKey).not.toBe(oldKey)
    expect(posterOf(id)).toContain(`/addon/${newKey}.`)
    // 404: allowed in, and this video gives no picture.
    expect((await s.request(new URL(posterOf(id)).pathname)).status).toBe(404)
    expect(posterOf('lms:elsewhere')).toBe(elsewhere)
    const [watched] = await (await call('/watch-state', { bearer: after })).json()
    expect(watched.poster).toBe(posterOf(id))
  })

  it("refuses an add-on of a member's own whose answer unpacks to too much", async () => {
    const { s, token } = await setup()
    const { gzipSync } = await import('node:zlib')
    const http = await import('node:http')
    const packed = gzipSync(JSON.stringify({ ...LINKED_STREAMS, id: 'org.big', description: 'x'.repeat(50 * 1024 * 1024) }))
    const addon = http.createServer((_q, r) => r.setHeader('content-encoding', 'gzip').end(packed))
    await new Promise<void>((r) => addon.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(addon.address() as { port: number }).port}/manifest.json`

    let read = 0
    // Plain fetch, because the real one refuses this machine's address. Counts what gets unpacked.
    const countingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init)
      const counter = new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, out) => { read += chunk.byteLength; out.enqueue(chunk) } })
      return new Response(res.body!.pipeThrough(counter), res)
    }) as typeof fetch
    const halo = haloRoutes(s.deps, { memberFetch: countingFetch })
    const headers = { host: 'lms.test', authorization: `Bearer ${await token()}`, 'content-type': 'application/json' }
    const peer = { incoming: { socket: { remoteAddress: '127.0.0.1', remotePort: 50000, remoteFamily: 'IPv4' } } }
    const res = await halo.request('http://lms.test/addons', { method: 'PUT', headers, body: JSON.stringify([url]) }, peer)
    addon.close()

    expect(res.status).toBe(400)
    expect(read).toBeLessThan(2 * 1024 * 1024)
  })

  it('limits the subtitle files one member fetches through it, in number and time', async () => {
    const { s, token, member } = await setup()
    const signals: Array<AbortSignal | null | undefined> = []
    const memberFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal)
      return new Response('WEBVTT')
    }) as typeof fetch
    const halo = haloRoutes(s.deps, { memberFetch })
    const peer = { incoming: { socket: { remoteAddress: '127.0.0.1', remotePort: 50000, remoteFamily: 'IPv4' } } }
    const fetchFile = (bearer: string) =>
      halo.request('http://lms.test/addon-proxy?url=https://subs.test/en.vtt', { headers: { host: 'lms.test', authorization: `Bearer ${bearer}` } }, peer)

    const mine = await token()
    for (let i = 0; i < 120; i++) expect((await fetchFile(mine)).status).toBe(200)
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true)
    const refused = await fetchFile(mine)
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(signals).toHaveLength(120)

    // Nobody else is held up by it.
    const [owner] = s.deps.db.select().from(users).all().filter((user) => user.publicId !== member.id)
    expect((await fetchFile(await token({ accountId: owner!.publicId }))).status).toBe(200)
  })

  it("lists them in the owner's order, and marks one the owner keeps off Home", async () => {
    const { s, call, token, cookie } = await setup()
    const bearer = await token()
    await s.request('/api/links/order', { method: 'PUT', body: { ids: ['L1nkStreams00002', 'L1nkCinemeta0001'] }, cookie })
    expect((await s.request('/api/links/L1nkCinemeta0001', { method: 'PATCH', body: { hideCatalogs: true }, cookie })).status).toBe(200)
    const { global } = await (await call('/addons', { bearer })).json()
    expect(global.map((a: { id: string }) => a.id)).toEqual(['lms-files', 'L1nkStreams00002', 'L1nkCinemeta0001'])
    expect(global[2]).toMatchObject({ hideCatalogs: true, manifest: { catalogs: [] } })
    expect(global[1].hideCatalogs).toBeUndefined()
    // A logo the owner set reaches Halo in place of the add-on's own.
    await s.request('/api/links/L1nkStreams00002', { method: 'PATCH', body: { logo: 'https://img.test/streams.png' }, cookie })
    const again = (await (await call('/addons', { bearer })).json()).global
    expect(again[1].manifest.logo).toBe('https://img.test/streams.png')
  })

  it('finds streams from the files and the linked add-ons, ranked', async () => {
    const { call, token } = await setup()
    const res = await call('/streams?type=movie&videoId=tt1111111&ownAddons=device&lineMbps=50&runtimeSeconds=6000', { bearer: await token() })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results.map((r: { addon: { id: string } }) => r.addon.id)).toEqual(['lms-files', 'L1nkStreams00002'])
    const own = body.results[0].streams[0]
    expect(own.url).toMatch(/^http:\/\/lms\.test\/media\/f\//)
    expect(own.halo).toEqual({ rank: expect.any(Number), fit: expect.stringMatching(/^(fits|overBudget)$/) })
    expect(body.results[1].streams[0].url).toBe('https://cdn.test/harbour-1080p.mkv')
    expect((await call('/streams?type=movie&videoId=tt1111111&ownAddons=server', { bearer: await token() })).status).toBe(400)
    expect((await call('/streams?type=movie&videoId=tt1111111&lineMbps=-1', { bearer: await token() })).status).toBe(400)
  })

  it('hides the addresses of an add-on that plays through this server', async () => {
    const { s, call, token, cookie } = await setup()
    await s.request('/api/links/L1nkStreams00002', { method: 'PATCH', body: { relayed: true }, cookie })
    const res = await call('/streams?type=movie&videoId=tt1111111&ownAddons=device', { bearer: await token() })
    const text = await res.text()
    expect(text).not.toContain('cdn.test')
    const [stream] = JSON.parse(text).results[1].streams
    expect(stream.url).toMatch(/^http:\/\/lms\.test\/media\/x\/.+\/video\.mkv$/)
    expect(stream.behaviorHints).toMatchObject({ filename: 'The.Long.Harbour.2019.1080p.mkv', videoSize: 2_000_000_000 })
  })

  describe('playing the next episode', () => {
    /** Files named `… 1080p.mkv` have that picture height. */
    const prober = async (path: string) => {
      const height = Number(/ (\d+)p\.mkv$/.exec(path)?.[1] ?? 0)
      return height ? { durationSec: 60, container: null, video: { codec: 'h264', width: 0, height, hdr: false }, audio: [], subtitles: [] } : null
    }
    const withEpisodes = async (...names: string[]) => {
      const ctx = await setup({ prober })
      for (const name of names) writeFile(ctx.root, `tv/Northbound/Season 02/Northbound.${name}.mkv`)
      await ctx.s.request(`/api/libraries/${ctx.shows.id}/scan`, { method: 'POST', body: {}, cookie: ctx.cookie })
      await ctx.s.deps.scanner.whenIdle()
      const bearer = await ctx.token()
      const get = async (path: string) => (await ctx.call(path, { bearer })).json()

      const { results } = await get('/streams?type=series&videoId=tt2222222:2:8')
      const groupOf = (picture: string) =>
        results[0].streams.find((x: { name: string }) => x.name.includes(picture)).behaviorHints.bingeGroup as string
      const next = (picture: string, addon = 'lms-files') =>
        get(`/next-episode?type=series&metaId=tt2222222&videoId=tt2222222:2:8&addon=${addon}&bingeGroup=${encodeURIComponent(groupOf(picture))}`)
      return { next }
    }

    it('carries on when the next file is in another quality', async () => {
      const { next } = await withEpisodes('S02E08 1080p', 'S02E09 720p')
      const { video, stream } = await next('1080p')
      expect(video.id).toBe('tt2222222:2:9')
      expect(stream.name).toContain('720p')
    })

    it('stays with the watched copy, or takes the closest one', async () => {
      const both = await withEpisodes('S02E08 2160p', 'S02E08 1080p', 'S02E09 2160p', 'S02E09 1080p')
      expect((await both.next('1080p')).stream.name).toContain('1080p')
      expect((await both.next('2160p')).stream.name).toContain('2160p')

      const one = await withEpisodes('S02E08 2160p', 'S02E08 1080p', 'S02E09 720p')
      expect((await one.next('1080p')).stream.name).toContain('720p')
      // Another add-on's source is never replaced with a file of this server.
      expect((await one.next('1080p', 'L1nkStreams00002')).stream).toBeNull()
    })
  })

  it('describes catalogue titles from the linked catalogue and the server titles from the files', async () => {
    const { call, token, linkAsked } = await setup()
    const bearer = await token()
    const meta = await (await call('/meta?type=movie&id=tt1111111&ownAddons=device', { bearer })).json()
    expect(meta.meta.runtime).toBe('100 min')
    expect(linkAsked.some((u) => u.startsWith('https://cinemeta.test/meta/'))).toBe(true)

    const { global } = await (await call('/addons', { bearer })).json()
    const films = global[0].manifest.catalogs.find((c: { type: string }) => c.type === 'movie')
    const catalog = await (await call(`/catalog?addon=lms-files&type=movie&id=${films.id}`, { bearer })).json()
    const untitled = catalog.metas.find((m: { id: string }) => m.id.startsWith('lms:'))
    const own = await (await call(`/meta?type=movie&id=${encodeURIComponent(untitled.id)}&ownAddons=device`, { bearer })).json()
    expect(own.meta.id).toBe(untitled.id)
    expect((await call('/catalog?addon=not-installed&type=movie&id=x', { bearer })).status).toBe(403)
  })

  it("keeps a member's own add-ons, marking copies of everyone's", async () => {
    const { call, token, memberAsked } = await setup()
    const bearer = await token()
    const saved = await call('/addons', { bearer, body: ['https://mine.test/manifest.json', 'https://streams.test/key=owner-secret/manifest.json'] })
    expect(saved.status).toBe(200)
    const list = await saved.json()
    expect(list.map((a: { manifest: { name: string }; providedGlobally?: boolean }) => [a.manifest.name, a.providedGlobally ?? false])).toEqual([['Mine', false], ['Example Streams', true]])
    expect(memberAsked).toHaveLength(2)

    // Kept entries keep their ids and are not fetched again.
    const again = await (await call('/addons', { bearer, body: ['https://mine.test/manifest.json'] })).json()
    expect(again.map((a: { id: string }) => a.id)).toEqual([list[0].id])
    expect(memberAsked).toHaveLength(2)

    expect((await call(`/addons/${list[0].id}`, { bearer, method: 'PATCH', body: { hideCatalogs: true } })).status).toBe(200)
    expect((await call('/addons/global', { bearer, body: [] })).status).toBe(403)
    expect((await call('/addons', { bearer, body: ['https://broken.test/manifest.json'] })).status).toBe(400)
    expect((await call('/addons', { bearer, body: ['https://mine.test/manifest.json', 'https://mine.test/manifest.json'] })).status).toBe(400)
  })

  it('syncs library, watch history and settings with newest-wins', async () => {
    const { call, token } = await setup()
    const bearer = await token()
    const t0 = Date.now() - 60_000
    const item = { id: 'movie:tt1111111', type: 'movie', name: 'The Long Harbour', addedAt: t0, updatedAt: t0 + 2000 }
    await call('/library', { bearer, body: [item] })
    await call('/library', { bearer, body: [{ ...item, name: 'Older write', updatedAt: t0 + 1500 }] })
    await call('/library', { bearer, body: [{ ...item, removedAt: t0 + 3000, updatedAt: t0 + 3000 }] })
    expect(await (await call('/library', { bearer })).json()).toEqual([{ ...item, removedAt: t0 + 3000, updatedAt: t0 + 3000 }])
    // Removal markers older than half a year are dropped on the next sync.
    const old = { id: 'movie:tt2222222', type: 'movie', name: 'Long Gone', addedAt: 1000, removedAt: 2000, updatedAt: 2000 }
    await call('/library', { bearer, body: [old] })
    expect((await (await call('/library', { bearer })).json()).map((i: { id: string }) => i.id)).toEqual(['movie:tt1111111'])

    const state = { videoId: 'tt1111111', itemId: 'movie:tt1111111', positionSec: 60, durationSec: 6000, watched: false, updatedAt: 1000 }
    await call('/watch-state', { bearer, body: [state] })
    expect(await (await call('/watch-state', { bearer })).json()).toEqual([state])
    await call('/watch-state', { bearer, body: [{ ...state, removedAt: 2000, updatedAt: 2000 }] })
    expect(await (await call('/watch-state', { bearer })).json()).toEqual([])

    expect(await (await call('/settings', { bearer })).json()).toEqual({ value: {}, updatedAt: 0 })
    const future = Date.now() + 86_400_000
    const put = await (await call('/settings', { bearer, body: { value: { playbackRate: 1.5, newerAppField: 'kept' }, updatedAt: future } })).json()
    expect(put.value).toEqual({ playbackRate: 1.5, newerAppField: 'kept' })
    expect(put.updatedAt).toBeLessThanOrEqual(Date.now())
    expect((await call('/settings', { bearer, body: { value: { playbackRate: 9 }, updatedAt: 5 } })).status).toBe(400)
  })

  it('says what it does not offer', async () => {
    const { call, token } = await setup()
    const bearer = await token()
    expect(await (await call('/capabilities', { bearer })).json()).toEqual({ people: false, lookup: false, magnets: { enabled: false, cachedOnly: true }, ownAddonsOnDevice: true })
    expect((await call('/people/search?q=x', { bearer })).status).toBe(404)
    expect((await call('/nothing-here', { bearer })).status).toBe(404)
  })
})
