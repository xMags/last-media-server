import { describe, expect, it } from 'vitest'
import { AnswerCache, type FetchLike, LinkError, fetchJson, isHomeService, isPrivateAddress } from '../src/links/http.js'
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

  it("shows what an add-on is and offers, and lets the owner change its address after reconfiguring it", async () => {
    const OTHER = 'http://addon.test/bmV3LWNvbmZpZ3VyYXRpb24tdGhhdC1pcy1sb25n'
    const manifest = {
      id: 'org.example.archive', name: 'Family Archive', version: '1.0.0', types: ['movie'], resources: ['stream', 'catalog'],
      description: 'Films from the family archive.', logo: 'https://addon.test/logo.png', behaviorHints: { configurable: true, adult: false },
      catalogs: [{ type: 'movie', id: 'new', name: 'New arrivals' }],
    }
    const { s, cookie } = await setup(addonRoutes({ [`${ADDON}/manifest.json`]: manifest, [`${OTHER}/manifest.json`]: { ...manifest, version: '1.1.0' } }))
    const link = await (await s.request('/api/links', { body: { url: `${ADDON}/manifest.json` }, cookie })).json()
    expect(link.addon).toEqual({
      version: '1.0.0', description: 'Films from the family archive.', logo: 'https://addon.test/logo.png', types: ['movie'],
      resources: ['stream', 'catalog'], catalogs: [{ type: 'movie', name: 'New arrivals' }], configurable: true,
    })
    expect(await (await s.request(`/api/links/${link.id}`, { cookie })).json()).toMatchObject({ name: 'Family Archive', configureUrl: `${ADDON}/configure` })
    expect(JSON.stringify(await (await s.request('/api/links', { cookie })).json())).not.toContain(CONFIG)

    const bad = await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { url: 'http://nowhere.test/manifest.json' }, cookie })
    expect(bad.status).toBe(422)
    expect((await (await s.request(`/api/links/${link.id}`, { cookie })).json()).addon.version).toBe('1.0.0')
    const moved = await (await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { url: `${OTHER}/manifest.json` }, cookie })).json()
    expect(moved).toMatchObject({ address: 'http://addon.test/••••/manifest.json', addon: { version: '1.1.0' }, status: 'online' })
    expect((await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { token: 'x' }, cookie })).status).toBe(400)

    // The owner's logo wins over the add-on's own, and '' goes back to it.
    expect(moved).toMatchObject({ logo: 'https://addon.test/logo.png', customLogo: false })
    for (const bad of ['javascript:alert(1)', 'data:image/png;base64,AA', 'https://u:p@img.test/x.png', 'not a url']) {
      expect((await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { logo: bad }, cookie })).status).toBe(400)
    }
    const custom = await (await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { logo: 'https://img.test/mine.png' }, cookie })).json()
    expect(custom).toMatchObject({ logo: 'https://img.test/mine.png', customLogo: true, addon: { logo: 'https://addon.test/logo.png' } })
    const reset = await (await s.request(`/api/links/${link.id}`, { method: 'PATCH', body: { logo: '' }, cookie })).json()
    expect(reset).toMatchObject({ logo: 'https://addon.test/logo.png', customLogo: false })
  })

  it('explains why an address could not be linked', async () => {
    const { s, cookie } = await setup({
      'http://empty.test/manifest.json': { id: 'x', name: 'Catalog only', types: ['movie'], resources: ['catalog'] },
      'http://empty.test/x/manifest.json': { id: 'y', name: 'Nothing for apps', types: ['movie'], resources: ['addon_catalog'] },
    })
    const none = await s.request('/api/links', { body: { url: 'http://nowhere.test/manifest.json' }, cookie })
    expect(none.status).toBe(422)
    expect((await none.json()).message).toBe("Couldn't reach the service.")
    const catalogOnly = await s.request('/api/links', { body: { url: 'http://empty.test/manifest.json' }, cookie })
    expect(catalogOnly.status).toBe(201)
    const nothing = await s.request('/api/links', { body: { url: 'http://empty.test/x/manifest.json' }, cookie })
    expect(nothing.status).toBe(422)
    expect((await nothing.json()).message).toBe('That add-on offers nothing this server can pass on.')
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

    // A new key is checked before it replaces the old one.
    const wrongKey = await s.request(`/api/links/${ok.id}`, { method: 'PATCH', body: { token: 'nope' }, cookie })
    expect(wrongKey.status).toBe(422)
    expect((await s.request(`/api/links/${ok.id}`, { method: 'PATCH', body: { token: 'linked-secret' }, cookie })).status).toBe(200)
    expect((await s.request(`/api/links/${ok.id}`, { method: 'PATCH', body: { hideCatalogs: true }, cookie })).status).toBe(400)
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

describe('remembered answers', () => {
  it('are limited by their total size, dropping the oldest', () => {
    const cache = new AnswerCache<string>(1000, 100)
    cache.set('a', 'x'.repeat(40), 0)
    cache.set('b', 'y'.repeat(40), 0)
    cache.set('c', 'z'.repeat(40), 0)
    expect([cache.get('a', 1), cache.get('b', 1)?.length, cache.get('c', 1)?.length]).toEqual([undefined, 40, 40])
    // Too large to keep at all.
    cache.set('d', 'w'.repeat(200), 0)
    expect(cache.get('d', 1)).toBeUndefined()
    // What was dropped no longer counts.
    cache.set('e', 'v'.repeat(90), 0)
    expect(cache.get('e', 1)).toHaveLength(90)
    expect(cache.get('e', 1001)).toBeUndefined()
  })

  it('tell a remembered miss from nothing remembered', () => {
    const cache = new AnswerCache<object | null>(1000)
    cache.set('miss', null)
    expect(cache.get('miss')).toBeNull()
    expect(cache.get('never asked')).toBeUndefined()
  })
})

describe('requests to other services', () => {
  it('caps the size of an answer', async () => {
    const big = (async () => new Response('x'.repeat(5000))) as FetchLike
    await expect(fetchJson('http://a.test/', { maxBytes: 1000 }, big)).rejects.toThrow(new LinkError('The service sent too much data.'))
  })

  it('follows a few redirects, never from the internet into a private address', async () => {
    const seen: Array<{ url: string; auth: string | null }> = []
    const hops: Record<string, string> = {
      'http://public.test/a': 'http://other.test/b',
      'http://public.test/upgrade': 'https://public.test/safe',
      'https://public.test/downgrade': 'http://public.test/plain',
      'http://public.test/private': 'http://192.168.1.10/admin',
      'http://public.test/sneaky': 'http://inside.test/x',
      'http://public.test/loop': 'http://public.test/loop',
      'http://public.test/ftp': 'ftp://public.test/x',
      'http://192.168.1.5/a': 'http://10.0.0.2/b',
    }
    const spy = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input)
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') })
      expect(init?.redirect).toBe('manual')
      const to = hops[url]
      return to ? new Response(null, { status: 307, headers: { location: to } }) : Response.json({ at: url })
    }) as FetchLike
    const resolve = async (host: string) => (host === 'inside.test' ? ['10.1.2.3'] : ['93.184.216.34'])

    expect(await fetchJson('http://public.test/a', { headers: { authorization: 'Bearer k' }, resolve }, spy)).toEqual({ at: 'http://other.test/b' })
    // The key stays with the host it was for.
    expect(seen.map((s) => s.auth)).toEqual(['Bearer k', null])
    // It follows a move to https there, but isn't sent on readable.
    seen.length = 0
    await fetchJson('http://public.test/upgrade', { headers: { authorization: 'Bearer k' }, resolve }, spy)
    await fetchJson('https://public.test/downgrade', { headers: { authorization: 'Bearer k' }, resolve }, spy)
    expect(seen.map((s) => s.auth)).toEqual(['Bearer k', 'Bearer k', 'Bearer k', null])
    await expect(fetchJson('http://public.test/private', { resolve }, spy)).rejects.toThrow('The service redirected to a private address.')
    await expect(fetchJson('http://public.test/sneaky', { resolve }, spy)).rejects.toThrow('The service redirected to a private address.')
    await expect(fetchJson('http://public.test/loop', { resolve }, spy)).rejects.toThrow('The service redirected too many times.')
    await expect(fetchJson('http://public.test/ftp', { resolve }, spy)).rejects.toThrow('not http or https')
    // A service the owner linked on the home network may move within it.
    expect(await fetchJson('http://192.168.1.5/a', { resolve }, spy)).toEqual({ at: 'http://10.0.0.2/b' })
    await expect(fetchJson('file:///etc/passwd', {}, spy)).rejects.toThrow('Only http and https addresses work.')
  })

  it('keeps a public service away from the home network, whatever its DNS says later', async () => {
    const redirect = (async () => new Response(null, { status: 302, headers: { location: 'http://192.168.1.10/admin' } })) as FetchLike
    const refused = 'The service redirected to a private address.'
    const both = async () => ['93.184.216.34', '10.9.9.9']
    await expect(fetchJson('http://public.test/', { resolve: both }, redirect)).rejects.toThrow(refused)
    const homeNow = async () => ['10.9.9.9']
    await expect(fetchJson('http://public.test/', { resolve: homeNow, onHomeNetwork: false }, redirect)).rejects.toThrow(refused)
  })

  it.each([
    ['http://192.168.1.5:8080', [], true],
    ['http://8.8.8.8', [], false],
    ['http://media.test', ['192.168.1.5'], true],
    ['http://media.test', ['93.184.216.34'], false],
    // Its owner could have added the private address to get inside.
    ['http://media.test', ['93.184.216.34', '192.168.1.5'], false],
    // Nobody outside answers for these names, and a home device may have a public IPv6 address too.
    ['http://nas.lan', ['192.168.1.5', '2606:4700::1'], true],
    ['http://nas:8080', ['192.168.1.5', '2606:4700::1'], true],
    ['http://media.test', [], null],
    ['not an address', [], null],
  ])('takes %s at %j for a home service: %s', async (url, addresses, expected) => {
    expect(await isHomeService(url, async () => addresses)).toBe(expected)
  })

  it.each([
    ['127.0.0.1', true], ['10.4.0.1', true], ['100.100.1.1', true], ['172.20.0.1', true], ['192.168.0.9', true], ['169.254.1.1', true],
    ['::1', true], ['fd00::1', true], ['fe80::1', true], ['::ffff:192.168.1.1', true],
    ['93.184.216.34', false], ['172.32.0.1', false], ['2606:4700::1', false],
  ])('treats %s as private: %s', (ip, expected) => expect(isPrivateAddress(ip)).toBe(expected))

  it('matches manifest resources by type and id prefix', () => {
    const m = { id: 'a', name: 'a', types: ['movie'], idPrefixes: ['tt'], resources: ['stream', { name: 'subtitles', types: ['series'], idPrefixes: ['kitsu:'] }] }
    expect(addonServes(m, 'stream', 'movie', 'tt1')).toBe(true)
    expect(addonServes(m, 'stream', 'series', 'tt1')).toBe(false)
    expect(addonServes(m, 'subtitles', 'series', 'kitsu:1')).toBe(true)
    expect(addonServes(m, 'subtitles', 'series', 'tt1')).toBe(false)
    // Without an id, any id: how Halo picks the add-on that adds cast photos.
    expect(addonServes(m, 'subtitles', 'series')).toBe(true)
  })
})

describe('catalogue and detail add-ons in Halo', () => {
  const META = 'http://meta.test'
  const TMDB = 'http://tmdb.test'
  const routes = (): Routes => ({
    [`${META}/manifest.json`]: {
      id: 'com.example.meta', name: 'Meta', types: ['movie', 'series'], idPrefixes: ['tt'], resources: ['catalog', 'meta'],
      catalogs: [{ type: 'movie', id: 'top', name: 'Popular', extra: [{ name: 'genre', options: ['Drama'] }, { name: 'skip' }] }],
    },
    [`${META}/catalog/movie/top.json`]: { metas: [{ id: 'tt0000001', type: 'movie', name: 'Old Film' }, 'junk', { name: 'no id' }] },
    [`${META}/catalog/movie/top/genre=Drama&skip=50.json`]: { metas: [{ id: 'tt0000002', type: 'movie', name: 'Sad Film' }] },
    [`${META}/meta/movie/tt0000001.json`]: { meta: { id: 'tt0000001', type: 'movie', name: 'Old Film', app_extras: { cast: [{ name: 'No Photo' }] } } },
    [`${META}/meta/movie/tt0000009.json`]: { meta: null },
    [`${TMDB}/manifest.json`]: {
      id: 'tmdb-addon', name: 'TMDB', types: ['movie', 'series'], idPrefixes: ['tmdb:'], resources: ['catalog', 'meta'],
      catalogs: [{ type: 'series', id: 'tmdb.top', name: 'Popular' }],
    },
    [`${TMDB}/meta/movie/tt0000001.json`]: { meta: { id: 'tt0000001', app_extras: { cast: [{ name: 'Ann Actor', character: 'Lead', photo: 'https://img.test/a.jpg', id: 7 }, { name: 'Bad Photo', photo: 'http://img.test/b.jpg' }] } } },
    [`${TMDB}/meta/movie/tt0000009.json`]: { meta: { id: 'tt0000009', type: 'movie', name: 'Only in TMDB' } },
    // Ids go out encoded, as Halo sends them.
    [`${TMDB}/meta/series/tmdb%3A55.json`]: { meta: { id: 'tmdb:55', type: 'series', name: 'TMDB Show' } },
  })

  async function linked() {
    const ctx = await setup(routes())
    for (const url of [`${META}/manifest.json`, `${TMDB}/manifest.json`]) {
      expect((await ctx.s.request('/api/links', { body: { url }, cookie: ctx.cookie })).status).toBe(201)
    }
    const get = async (p: string) => (await ctx.s.request(`/addon/${ctx.halo}${p}`)).json()
    return { ...ctx, get }
  }

  it('lists their catalogues and id prefixes in our manifest, and which add-ons it provides', async () => {
    const { get } = await linked()
    const m = await get('/manifest.json')
    const ids = m.catalogs.map((c: { id: string }) => c.id)
    expect(ids).toEqual([expect.stringMatching(/^ln-[0-9A-Za-z]{16}-top$/), expect.stringMatching(/^ln-[0-9A-Za-z]{16}-tmdb\.top$/)])
    expect(m.catalogs[0]).toMatchObject({ type: 'movie', name: 'Popular', extra: [{ name: 'genre', options: ['Drama'] }, { name: 'skip' }] })
    const meta = m.resources.find((r: { name?: string }) => r.name === 'meta')
    expect(meta.idPrefixes).toEqual(expect.arrayContaining(['lms:', 'tt', 'tmdb:']))
    const { createHash } = await import('node:crypto')
    expect(m.providedAddons).toEqual([
      { id: 'com.example.meta', transportUrlSha256: createHash('sha256').update(`${META}/manifest.json`).digest('hex') },
      { id: 'tmdb-addon', transportUrlSha256: createHash('sha256').update(`${TMDB}/manifest.json`).digest('hex') },
    ])
  })

  it("follows the owner's order, and keeps a hidden add-on's catalogues out of apps", async () => {
    const { s, cookie, get, halo } = await linked()
    const links = await (await s.request('/api/links', { cookie })).json()
    const ids = links.map((l: { id: string }) => l.id)
    // Every id of the kind, once; anything else means the page is out of date.
    expect((await s.request('/api/links/order', { method: 'PUT', body: { ids: [ids[1]] }, cookie })).status).toBe(409)
    expect((await s.request('/api/links/order', { method: 'PUT', body: { ids: [ids[1], ids[1]] }, cookie })).status).toBe(409)
    const reordered = await (await s.request('/api/links/order', { method: 'PUT', body: { ids: [ids[1], ids[0]] }, cookie })).json()
    expect(reordered.map((l: { id: string }) => l.id)).toEqual([ids[1], ids[0]])
    expect((await get('/manifest.json')).catalogs.map((c: { name: string }) => c.name)).toEqual(['Popular', 'Popular'])
    expect((await get('/manifest.json')).catalogs[0].id).toMatch(/tmdb\.top$/)

    const hidden = await (await s.request(`/api/links/${ids[0]}`, { method: 'PATCH', body: { hideCatalogs: true }, cookie })).json()
    expect(hidden.hideCatalogs).toBe(true)
    const m = await get('/manifest.json')
    expect(m.catalogs.map((c: { id: string }) => c.id)).toEqual([expect.stringMatching(/tmdb\.top$/)])
    // Still asked for title details.
    expect((await get('/meta/movie/tt0000001.json')).meta.name).toBe('Old Film')
    expect((await s.request(`/addon/${halo}/catalog/movie/ln-${ids[0]}-top.json`)).status).toBe(502)
  })

  it('passes their catalogues on, with extras, keeping only entries that name a title', async () => {
    const { s, halo, get, fake } = await linked()
    const [top] = (await get('/manifest.json')).catalogs
    expect((await get(`/catalog/movie/${top.id}.json`)).metas.map((x: { id: string }) => x.id)).toEqual(['tt0000001'])
    expect((await get(`/catalog/movie/${top.id}/genre=Drama&skip=50.json`)).metas.map((x: { id: string }) => x.id)).toEqual(['tt0000002'])
    // A catalogue the add-on never declared is not asked for.
    fake.calls.length = 0
    expect((await s.request(`/addon/${halo}/catalog/movie/${top.id.replace(/-top$/, '-secret')}.json`)).status).toBe(502)
    expect(fake.calls).toEqual([])
  })

  it("describes titles by Halo's rules: first add-on that knows the id, plus cast photos from TMDB", async () => {
    const { get } = await linked()
    const film = (await get('/meta/movie/tt0000001.json')).meta
    expect(film.name).toBe('Old Film')
    expect(film.app_extras.cast).toEqual([{ name: 'Ann Actor', character: 'Lead', photo: 'https://img.test/a.jpg', tmdbId: 7 }, { name: 'Bad Photo' }])
    // The first add-on's miss is skipped; TMDB, asked by IMDb id for cast, is not asked for details.
    expect((await get('/meta/movie/tt0000009.json')).meta).toBeNull()
    expect((await get('/meta/series/tmdb:55.json')).meta.name).toBe('TMDB Show')
  })

  it("never asks them about this server's own titles", async () => {
    const { s, halo, fake } = await linked()
    fake.calls.length = 0
    expect((await s.request(`/addon/${halo}/meta/movie/lms:AAAAAAAAAAAAAAAA.json`)).status).toBe(404)
    expect(fake.calls).toEqual([])
  })
})

describe('default add-ons', () => {
  it('are added once, stay removed when removed, and get their manifests when reachable', async () => {
    const { addDefaultAddons, DEFAULT_ADDONS } = await import('../src/links/defaults.js')
    const manifests: Routes = {}
    for (const a of DEFAULT_ADDONS) manifests[`${a.url}/manifest.json`] = { id: a.name, name: a.name, types: ['movie'], resources: ['meta'] }
    const fake = fakeFetch(manifests)
    const s = makeServer({ fetch: fake.fn })
    const cookie = await s.claim()
    expect(addDefaultAddons(s.deps.db, new Date())).toBe(3)
    const listed = await (await s.request('/api/links', { cookie })).json()
    expect(listed.map((l: { name: string }) => l.name)).toEqual(['Cinemeta', 'OpenSubtitles v3', 'The Movie Database'])

    await s.deps.links.fillManifests()
    expect(s.deps.links.addons().map((a) => a.manifest.id)).toEqual(['Cinemeta', 'OpenSubtitles v3', 'The Movie Database'])

    await s.request(`/api/links/${listed[1].id}`, { method: 'DELETE', cookie })
    expect(addDefaultAddons(s.deps.db, new Date())).toBe(0)
    expect((await (await s.request('/api/links', { cookie })).json())).toHaveLength(2)
    // Nothing internal shows up in the console's settings.
    expect(JSON.stringify(await (await s.request('/api/settings', { cookie })).json())).not.toContain('internal')
  })
})
