import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { settings, users } from '../src/db/schema.js'
import { haloRoutes } from '../src/halo/routes.js'
import { HALO_CLIENT_ID } from '../src/oidc/service.js'
import { type TestResponse, makeServer } from './helpers.js'

const API_KEY = '0123456789abcdef0123456789abcdef'
const OTHER_KEY = 'fedcba9876543210fedcba9876543210'
const READ_TOKEN = `${'a'.repeat(40)}.${'b'.repeat(60)}.${'c'.repeat(43)}`

const ANSWERS: Record<string, unknown> = {
  '/3/search/person': { results: [{ id: 525, name: 'Ann Director', known_for_department: 'Directing', profile_path: '/ann.jpg', popularity: 12, known_for: [{ title: 'The Long Harbour' }] }] },
  '/3/person/525': {
    id: 525, name: 'Ann Director', known_for_department: 'Directing', biography: 'Makes films.',
    combined_credits: { crew: [{ media_type: 'movie', id: 7, title: 'The Long Harbour', job: 'Director', department: 'Directing', release_date: '2019-05-01', popularity: 9 }] },
  },
  '/3/movie/7/external_ids': { imdb_id: 'tt1111111' },
  '/3/find/tt1111111': { movie_results: [{ id: 7, title: 'The Long Harbour', release_date: '2019-05-01' }] },
}

/** A TMDB that accepts the keys in `accepted` and can go offline. */
function fakeTmdb() {
  const tmdb = { accepted: new Set([API_KEY, OTHER_KEY, READ_TOKEN]), offline: false, asked: [] as string[] }
  const tmdbFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    tmdb.asked.push(url.pathname)
    if (tmdb.offline) throw new TypeError('fetch failed')

    const bearer = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '')
    const key = url.searchParams.get('api_key') ?? bearer ?? ''
    if (!tmdb.accepted.has(key)) return Response.json({}, { status: 401 })
    return Response.json(ANSWERS[url.pathname] ?? {}, { status: url.pathname in ANSWERS ? 200 : 404 })
  }) as typeof fetch
  return { tmdb, tmdbFetch }
}

async function setup() {
  const { tmdb, tmdbFetch } = fakeTmdb()
  const s = makeServer({ tmdbFetch })
  const cookie = await s.claim()
  const saveKey = (key: string) => s.request('/api/settings/tmdb-key', { method: 'PUT', body: { key }, cookie })
  const keyStatus = async () => (await (await s.request('/api/settings', { cookie })).json()).tmdbKey

  const owner = s.deps.db.select().from(users).where(eq(users.role, 'owner')).get()!
  const bearer = await haloToken(s, owner.publicId)
  const routes = haloRoutes(s.deps)
  const halo = async (path: string): Promise<TestResponse> =>
    routes.request(`http://lms.test${path}`, { headers: { host: 'lms.test', authorization: `Bearer ${bearer}` } }, {
      incoming: { socket: { remoteAddress: '127.0.0.1', remotePort: 50000, remoteFamily: 'IPv4' } },
    })
  return { s, cookie, tmdb, saveKey, keyStatus, halo }
}

/** An access token as the sign-in service issues it to Halo after a sign-in. */
async function haloToken(s: ReturnType<typeof makeServer>, accountId: string): Promise<string> {
  const provider = s.deps.oidc.providerFor('http://lms.test')
  const client = (await provider.Client.find(HALO_CLIENT_ID))!
  const grant = new provider.Grant({ accountId, clientId: client.clientId })
  grant.addOIDCScope('openid profile')
  const token = new provider.AccessToken({ accountId, client, grantId: await grant.save(), scope: 'openid profile', gty: 'authorization_code' })
  return token.save()
}

describe("the owner's TMDB key", () => {
  it.each([['an API key', API_KEY], ['a read access token', READ_TOKEN]])('keeps %s TMDB accepts, sealed and never sent back', async (_, key) => {
    const { s, saveKey, keyStatus } = await setup()
    expect(await keyStatus()).toBe('none')

    const saved = await saveKey(`  ${key}\n`)
    const body = await saved.text()
    expect(JSON.parse(body).tmdbKey).toBe('working')
    expect(body).not.toContain(key)
    expect(await keyStatus()).toBe('working')
    expect(JSON.stringify(s.deps.db.select().from(settings).all())).not.toContain(key)
  })

  it('refuses anything else and says why, leaving the saved key alone', async () => {
    const { tmdb, saveKey, keyStatus } = await setup()
    await saveKey(API_KEY)
    tmdb.asked.length = 0

    const malformed = await saveKey('not a key')
    expect(malformed.status).toBe(400)
    expect((await malformed.json()).message).toMatch(/isn't a TMDB key/)
    expect(tmdb.asked).toEqual([])

    expect((await (await saveKey('f'.repeat(32))).json()).message).toMatch(/refused this key/)
    tmdb.offline = true
    expect((await (await saveKey(OTHER_KEY)).json()).message).toMatch(/Couldn't reach TMDB/)
    expect(await keyStatus()).toBe('working')
  })

  it('cannot be set unchecked, or by anyone but the owner', async () => {
    const { s, cookie } = await setup()
    expect((await s.request('/api/settings', { method: 'PATCH', body: { tmdbKey: API_KEY }, cookie })).status).toBe(400)
    expect((await s.request('/api/settings/tmdb-key', { method: 'PUT', body: { key: API_KEY } })).status).toBe(401)
    expect((await s.request('/api/settings/tmdb-key', { method: 'DELETE' })).status).toBe(401)
  })
})

describe('people search in Halo', () => {
  it('is off until there is a key, and off again once it is removed', async () => {
    const { s, cookie, saveKey, halo } = await setup()
    const offered = async () => (await halo('/capabilities')).json()
    expect(await offered()).toMatchObject({ people: false, lookup: false })
    for (const path of ['/people/search?q=ann', '/people/525', '/lookup?source=imdb&id=tt1111111']) {
      const res = await halo(path)
      expect([res.status, await res.json()]).toEqual([404, { error: 'not_available' }])
    }

    await saveKey(API_KEY)
    expect(await offered()).toMatchObject({ people: true, lookup: true })
    expect((await s.request('/api/settings/tmdb-key', { method: 'DELETE', cookie })).status).toBe(200)
    expect(await offered()).toMatchObject({ people: false, lookup: false })
  })

  it('finds people, their titles and what a pasted link names', async () => {
    const { saveKey, halo } = await setup()
    await saveKey(API_KEY)

    const { people } = await (await halo('/people/search?q=ann')).json()
    expect(people).toMatchObject([{ tmdbId: 525, name: 'Ann Director', knownFor: 'Directing', knownForTitles: ['The Long Harbour'] }])
    const page = await (await halo('/people/525')).json()
    expect(page).toMatchObject({ person: { name: 'Ann Director', biography: 'Makes films.' }, credits: [{ imdbId: 'tt1111111', year: '2019', roles: ['director'] }], partial: false })
    const title = await (await halo('/lookup?source=imdb&id=tt1111111')).json()
    expect(title).toMatchObject({ kind: 'title', type: 'movie', id: 'tt1111111', name: 'The Long Harbour' })

    expect((await halo('/people/search?q=a')).status).toBe(400)
    expect((await halo('/people/999')).status).toBe(404)
  })

  it('turns off when TMDB drops the key, until a new one is saved', async () => {
    const { tmdb, saveKey, keyStatus, halo } = await setup()
    await saveKey(API_KEY)
    tmdb.accepted.delete(API_KEY)

    expect((await halo('/people/525')).status).toBe(502)
    expect(await keyStatus()).toBe('refused')
    expect(await (await halo('/capabilities')).json()).toMatchObject({ people: false, lookup: false })

    await saveKey(OTHER_KEY)
    expect(await keyStatus()).toBe('working')
    expect((await halo('/people/525')).status).toBe(200)
  })

  it('stays on through a TMDB outage', async () => {
    const { tmdb, saveKey, keyStatus, halo } = await setup()
    await saveKey(API_KEY)
    tmdb.offline = true
    expect((await halo('/people/525')).status).toBe(502)
    expect(await keyStatus()).toBe('working')
  })

  it("keeps one member from spending the owner's key", async () => {
    const { saveKey, halo } = await setup()
    await saveKey(API_KEY)
    for (let i = 0; i < 60; i++) expect((await halo('/people/search?q=ann')).status).toBe(200)

    const blocked = await halo('/lookup?source=imdb&id=tt1111111')
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  })
})
