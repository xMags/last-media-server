import { generateKeyPairSync } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { SignJWT, createLocalJWKSet, type JWK } from 'jose'
import { describe, expect, it } from 'vitest'
import { type SsoFetch, SsoService } from '../src/auth/sso.js'
import { setSettings } from '../src/config/settings.js'
import { accessKeys, linkedServices, userIdentities, users } from '../src/db/schema.js'
import { haloRoutes } from '../src/halo/routes.js'
import { silentLogger } from '../src/log.js'
import { setupLibraries } from './fixtures.js'
import type { TestResponse } from './helpers.js'

const ISSUER = 'https://idp.test/realm'
const HALO_CLIENT = 'halo'

/** Discovery only: tokens are checked against keys handed to the routes directly. */
const discovery: SsoFetch = async (url) =>
  new URL(url).pathname === '/realm/.well-known/openid-configuration'
    ? Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/certs`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] })
    : new Response('not found', { status: 404 })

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

async function setup() {
  const ctx = await setupLibraries()
  const { s, cookie } = ctx
  const db = s.deps.db
  s.deps.sso = new SsoService({ db, secret: s.deps.secret, log: silentLogger, fetch: discovery })
  setSettings(db, { ssoEnabled: true, ssoIssuer: ISSUER, ssoClientId: 'lms', haloClientId: HALO_CLIENT })

  const member = await (await s.request('/api/users', { body: { name: 'Riya' }, cookie })).json()
  const memberRow = db.select().from(users).where(eq(users.publicId, member.id)).get()!
  db.insert(userIdentities).values({ userId: memberRow.id, issuer: ISSUER, subject: 'riya-sub', email: 'riya@example.com', createdAt: new Date() }).run()

  const now = new Date()
  db.insert(linkedServices).values([
    { publicId: 'L1nkCinemeta0001', kind: 'addon', name: 'Cinemeta', url: 'https://cinemeta.test', manifest: JSON.stringify(CINEMETA_MANIFEST), createdAt: now },
    { publicId: 'L1nkStreams00002', kind: 'addon', name: 'Example Streams', url: 'https://streams.test/key=owner-secret', manifest: JSON.stringify(LINKED_STREAMS), createdAt: new Date(now.getTime() + 1) },
  ]).run()

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as JWK), kid: 'k1', alg: 'RS256' }
  const token = (claims: Record<string, unknown> = {}, expiresIn = '5m') =>
    new SignJWT({ sub: 'riya-sub', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer((claims.iss as string) ?? ISSUER)
      .setAudience((claims.aud as string) ?? HALO_CLIENT)
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(privateKey)

  const linkAsked: string[] = []
  const linkFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    linkAsked.push(url)
    if (url.startsWith('https://streams.test/key=owner-secret/stream/movie/tt1111111')) {
      return Response.json({ streams: [{ url: 'https://cdn.test/harbour-1080p.mkv', name: '1080p', behaviorHints: { filename: 'The.Long.Harbour.2019.1080p.mkv', videoSize: 2_000_000_000 } }] })
    }
    if (url.startsWith('https://cinemeta.test/meta/movie/tt1111111')) return Response.json({ meta: { id: 'tt1111111', type: 'movie', name: 'The Long Harbour', runtime: '100 min' } })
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

  const halo = new Hono().route('/halo', haloRoutes(s.deps, { getKey: createLocalJWKSet({ keys: [jwk] }), linkFetch, memberFetch }))
  const call = async (path: string, init: { bearer?: string; method?: string; body?: unknown } = {}): Promise<TestResponse> =>
    halo.request(`http://lms.test/halo${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'PUT'),
      headers: { host: 'lms.test', ...(init.bearer && { authorization: `Bearer ${init.bearer}` }), ...(init.body !== undefined && { 'content-type': 'application/json' }) },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    })
  return { ...ctx, db, member, memberRow, token, call, linkAsked, memberAsked }
}

describe('Halo account API', () => {
  it('tells Halo to sign in with the provider, once a Halo client is set', async () => {
    const { db, call } = await setup()
    expect(await (await call('/auth/config')).json()).toEqual({ mode: 'oidc', issuer: ISSUER, clientId: HALO_CLIENT, scopes: ['openid', 'profile', 'email', 'offline_access'] })
    setSettings(db, { haloClientId: '' })
    expect((await call('/auth/config')).status).toBe(503)
    expect((await call('/health')).status).toBe(200)
  })

  it('lets in invited members with a valid token and nobody else', async () => {
    const { call, token, member } = await setup()
    const me = await call('/auth/me', { bearer: await token() })
    expect(me.status).toBe(200)
    expect(await me.json()).toEqual({ id: member.id, username: 'Riya', isAdmin: false, createdAt: expect.any(Number) })

    expect((await call('/auth/me')).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({ aud: 'some-other-app' }) })).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({ iss: 'https://evil.test/realm' }) })).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({ sub: 'never-invited' }) })).status).toBe(401)
    expect((await call('/auth/me', { bearer: await token({}, '-1m') })).status).toBe(401)
    expect((await call('/auth/me', { bearer: 'not.a.token' })).status).toBe(401)
  })

  it('lets in the owner once they link their account', async () => {
    const { db, call, token } = await setup()
    const owner = db.select().from(users).where(eq(users.role, 'owner')).get()!
    expect((await call('/auth/me', { bearer: await token({ sub: 'owner-sub' }) })).status).toBe(401)
    db.insert(userIdentities).values({ userId: owner.id, issuer: ISSUER, subject: 'owner-sub', email: null, createdAt: new Date() }).run()
    const me = await call('/auth/me', { bearer: await token({ sub: 'owner-sub' }) })
    expect(me.status).toBe(200)
    expect(await me.json()).toEqual({ id: owner.publicId, username: owner.name, isAdmin: false, createdAt: expect.any(Number) })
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
    const item = { id: 'movie:tt1111111', type: 'movie', name: 'The Long Harbour', addedAt: 1000, updatedAt: 2000 }
    await call('/library', { bearer, body: [item] })
    await call('/library', { bearer, body: [{ ...item, name: 'Older write', updatedAt: 1500 }] })
    await call('/library', { bearer, body: [{ ...item, removedAt: 3000, updatedAt: 3000 }] })
    expect(await (await call('/library', { bearer })).json()).toEqual([{ ...item, removedAt: 3000, updatedAt: 3000 }])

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
