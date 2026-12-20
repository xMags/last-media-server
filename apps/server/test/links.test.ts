import { describe, expect, it } from 'vitest'
import { type FetchLike, LinkError, fetchJson } from '../src/links/http.js'
import { addonServes } from '../src/links/service.js'
import { makeServer } from './helpers.js'

type Handler = (url: URL, init: RequestInit | undefined) => Response
type Routes = Record<string, object | Handler>

/** Answers by origin + path; anything else fails like an unreachable host. */
function fakeFetch(routes: Routes) {
  const calls: string[] = []
  const fn = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push(url.toString())
    const route = routes[url.origin + url.pathname]
    if (!route) throw new TypeError('fetch failed')
    if (typeof route === 'function') return route(url, init)
    return new Response(JSON.stringify(route), { headers: { 'content-type': 'application/json' } })
  }) as FetchLike
  return { fn, calls }
}

const CONFIG = 'eyJxdWFsaXR5IjoiYWxsIiwia2V5Ijoic2VjcmV0In0'
const ADDON = `http://addon.test/${CONFIG}`

const addonRoutes = (overrides: Routes = {}): Routes => ({
  [`${ADDON}/manifest.json`]: {
    id: 'org.example.archive',
    name: 'Family Archive',
    version: '1.0.0',
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    resources: ['stream', { name: 'subtitles', types: ['movie'] }],
  },
  [`${ADDON}/stream/movie/tt0000001.json`]: {
    streams: [
      { url: 'https://cdn.example.net/film.mkv', name: '1080p', title: 'film.mkv', subtitles: [{ id: 's1', url: 'https://cdn.example.net/en.srt', lang: 'eng' }, { id: 'bad', url: 'ftp://x', lang: 'x' }] },
      { infoHash: 'abc', name: 'not http' },
      { url: 'magnet:?xt=urn:btih:abc' },
    ],
  },
  [`${ADDON}/subtitles/movie/tt0000001.json`]: { subtitles: [{ id: 'x', url: 'https://cdn.example.net/fr.srt', lang: 'fre' }] },
  ...overrides,
})

async function setup(routes: Routes) {
  const fake = fakeFetch(routes)
  const s = makeServer({ fetch: fake.fn })
  const cookie = await s.claim()
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const halo = (await (await s.request('/api/keys', { body: { userId: owner.id, label: 'TV', app: 'halo' }, cookie })).json()).key
  const lmp = (await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Player', app: 'lmp' }, cookie })).json()).key
  return { s, cookie, owner, halo, lmp, fake }
}

describe('linking services', () => {
  it('links an add-on from its manifest address and masks its private path', async () => {
    const { s, cookie } = await setup(addonRoutes())
    const res = await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })
    expect(res.status).toBe(201)
    const link = await res.json()
    expect(link).toMatchObject({ kind: 'addon', name: 'Family Archive', status: 'online', enabled: true, hasToken: false })
    expect(link.address).toBe('http://addon.test/••••/manifest.json')
    expect(JSON.stringify(await (await s.request('/api/links', { cookie })).json())).not.toContain(CONFIG)
    expect((await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })).status).toBe(409)
  })

  it('explains why an address could not be linked', async () => {
    const { s, cookie } = await setup({ 'http://empty.test/manifest.json': { id: 'x', name: 'Catalog only', types: ['movie'], resources: ['catalog'] } })
    const none = await s.request('/api/links', { body: { url: 'http://nowhere.test/manifest.json' }, cookie })
    expect(none.status).toBe(422)
    expect((await none.json()).message).toBe("Couldn't reach the service.")
    const catalogOnly = await s.request('/api/links', { body: { url: 'http://empty.test/manifest.json' }, cookie })
    expect((await catalogOnly.json()).message).toBe('That add-on offers no streams or subtitles to merge.')
    expect((await s.request('/api/links', { body: { url: 'file:///etc/passwd' }, cookie })).status).toBe(400)
  })

  it('needs the owner signed in', async () => {
    const { s, halo } = await setup({})
    expect((await s.request('/api/links')).status).toBe(401)
    // An app key is not a console sign-in.
    expect((await s.request('/api/links', { headers: { authorization: `Bearer ${halo}` } })).status).toBe(401)
  })
})

describe('linked add-ons in Halo', () => {
  it('adds their http streams and subtitles after our own, and drops the rest', async () => {
    const { s, cookie, halo } = await setup(addonRoutes())
    await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })
    const { streams } = await (await s.request(`/addon/${halo}/stream/movie/tt0000001.json`)).json()
    expect(streams).toHaveLength(1)
    expect(streams[0]).toMatchObject({ url: 'https://cdn.example.net/film.mkv', name: 'Family Archive\n1080p' })
    expect(streams[0].subtitles).toEqual([{ id: 's1', url: 'https://cdn.example.net/en.srt', lang: 'eng' }])
    const { subtitles } = await (await s.request(`/addon/${halo}/subtitles/movie/tt0000001.json`)).json()
    expect(subtitles.map((x: { lang: string }) => x.lang)).toEqual(['fre'])
  })

  it("asks only for what the manifest says it serves, and never about this server's own ids", async () => {
    const { s, cookie, halo, fake } = await setup(addonRoutes())
    await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })
    fake.calls.length = 0
    await s.request(`/addon/${halo}/stream/movie/lms:AAAAAAAAAAAAAAAA.json`)
    await s.request(`/addon/${halo}/subtitles/series/tt0000001:1:1.json`)
    expect(fake.calls).toEqual([])
  })

  it('keeps answering when a service fails, and shows the failure', async () => {
    const { s, cookie, halo } = await setup(addonRoutes({ [`${ADDON}/stream/movie/tt0000001.json`]: () => new Response('nope', { status: 500 }) }))
    await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })
    const res = await s.request(`/addon/${halo}/stream/movie/tt0000001.json`)
    expect(res.status).toBe(200)
    expect((await res.json()).streams).toEqual([])
    const [link] = await (await s.request('/api/links', { cookie })).json()
    expect(link).toMatchObject({ status: 'error', lastError: 'The service answered with HTTP 500.' })
  })

  it('skips a paused service', async () => {
    const { s, cookie, halo } = await setup(addonRoutes())
    const link = await (await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })).json()
    const paused = await (await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { enabled: false }, cookie })).json()
    expect(paused.status).toBe('paused')
    expect((await (await s.request(`/addon/${halo}/stream/movie/tt0000001.json`)).json()).streams).toEqual([])
    expect((await s.request(`/api/links/${link.id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(await (await s.request('/api/links', { cookie })).json()).toEqual([])
  })
})

describe('linked music providers in Last Music Player', () => {
  const P = 'http://radio.test:4527'
  const SRC = 'https://music.example.com/track/42'
  const providerRoutes = (): Routes => ({
    [`${P}/v1/providers`]: (_u, init) =>
      new Headers(init?.headers).get('authorization') === 'Bearer linked-secret'
        ? Response.json({ providers: [{ id: 'radio', name: 'Home Radio' }] })
        : new Response('no', { status: 401 }),
    [`${P}/v1/search`]: {
      results: [
        { sourceUrl: SRC, title: 'Far Song', artist: 'Remote Band', artworkUrl: `${P}/v1/artwork/abc?size=300`, catalogId: 'r1', albumCatalogId: 'ra1', provider: 'radio' },
        { sourceUrl: 'http://plain.example.com/x', title: 'Plain http is allowed through as given' },
        { title: 'No source, dropped' },
      ],
    },
    [`${P}/v1/resolve`]: (_u, init) => {
      const { url } = JSON.parse(String(init?.body))
      return url === SRC ? Response.json({ result: { sourceUrl: SRC, title: 'Far Song', streamUrl: `${P}/v1/stream/abc` }, results: [{ sourceUrl: SRC, title: 'Far Song' }] }) : new Response('{}', { status: 404 })
    },
  })

  it('refuses a provider whose key is wrong, and links it with the right one', async () => {
    const { s, cookie } = await setup(providerRoutes())
    const wrong = await s.request('/api/links', { body: { url: P, token: 'nope', kind: 'provider' }, cookie })
    expect((await wrong.json()).message).toBe('The service refused the key.')
    const ok = await (await s.request('/api/links', { body: { url: P, token: 'linked-secret' }, cookie })).json()
    expect(ok).toMatchObject({ kind: 'provider', name: 'Home Radio', hasToken: true })
  })

  it('merges search results, drops foreign catalogue ids and rewrites artwork', async () => {
    const { s, cookie, lmp } = await setup(providerRoutes())
    const link = await (await s.request('/api/links', { body: { url: P, token: 'linked-secret' }, cookie })).json()
    const { results } = await (await s.request('/v1/search?q=far', { headers: { authorization: `Bearer ${lmp}` } })).json()
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ sourceUrl: SRC, title: 'Far Song', provider: 'radio' })
    expect(results[0].catalogId).toBeUndefined()
    expect(results[0].albumCatalogId).toBeUndefined()
    expect(results[0].artworkUrl).toBe(`http://lms.test/v1/artwork/x-${link.id}?p=${encodeURIComponent('/v1/artwork/abc?size=300')}`)
    const art = await s.request(`${new URL(results[0].artworkUrl).pathname}${new URL(results[0].artworkUrl).search}&access_token=${lmp}`)
    expect(art.status).toBe(302)
    expect(art.headers.get('location')).toBe(`${P}/v1/artwork/abc?size=300&access_token=linked-secret`)
  })

  it('resolves a linked track to a stream that redirects to the provider', async () => {
    const { s, cookie, lmp } = await setup(providerRoutes())
    await s.request('/api/links', { body: { url: P, token: 'linked-secret' }, cookie })
    const r = await (await s.request('/v1/resolve', { body: { url: SRC }, headers: { authorization: `Bearer ${lmp}` } })).json()
    expect(r.results[0].sourceUrl).toBe(SRC)
    expect(r.result.streamUrl).toBe(`http://lms.test/v1/stream/linked?url=${encodeURIComponent(SRC)}`)
    const stream = await s.request(`/v1/stream/linked?url=${encodeURIComponent(SRC)}&access_token=${lmp}`)
    expect(stream.status).toBe(302)
    expect(stream.headers.get('location')).toBe(`${P}/v1/stream/abc?access_token=linked-secret`)
    // Without our key, nothing is sent on.
    expect((await s.request(`/v1/stream/linked?url=${encodeURIComponent(SRC)}`)).status).toBe(401)
    expect((await s.request('/v1/resolve', { body: { url: 'https://music.example.com/unknown' }, headers: { authorization: `Bearer ${lmp}` } })).status).toBe(404)
  })
})

describe('requests to other services', () => {
  it('caps the size of an answer', async () => {
    const big = (async () => new Response('x'.repeat(5000))) as FetchLike
    await expect(fetchJson('http://a.test/', { maxBytes: 1000 }, big)).rejects.toThrow(new LinkError('The service sent too much data.'))
  })

  it('refuses to follow redirects and non-http addresses', async () => {
    let redirect: RequestInit['redirect']
    const spy = (async (_: unknown, init?: RequestInit) => {
      redirect = init?.redirect
      return Response.json({})
    }) as FetchLike
    await fetchJson('http://a.test/', {}, spy)
    expect(redirect).toBe('error')
    await expect(fetchJson('file:///etc/passwd', {}, spy)).rejects.toThrow('Only http and https addresses work.')
  })

  it('matches manifest resources by type and id prefix', () => {
    const m = { id: 'a', name: 'a', types: ['movie'], idPrefixes: ['tt'], resources: ['stream', { name: 'subtitles', types: ['series'], idPrefixes: ['kitsu:'] }] }
    expect(addonServes(m, 'stream', 'movie', 'tt1')).toBe(true)
    expect(addonServes(m, 'stream', 'series', 'tt1')).toBe(false)
    expect(addonServes(m, 'subtitles', 'series', 'kitsu:1')).toBe(true)
    expect(addonServes(m, 'subtitles', 'series', 'tt1')).toBe(false)
  })
})
