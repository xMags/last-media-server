import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { makeServer } from './helpers.js'

/** Linked music passed on by this server, over real connections: links/relay.ts. */

const KEY = 'linked-secret'
const SONG = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251))
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(500)])
const songUrl = (name: string) => `https://music.example.com/${name}`

type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void
const servers: http.Server[] = []

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

async function serve(answer: Answer): Promise<string> {
  const server = http.createServer(answer)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Sends the song or the part asked for, as a music server does. */
const sendSong: Answer = (req, res) => {
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
  const from = Number(range?.[1] ?? 0)
  const to = range?.[2] ? Number(range[2]) : SONG.length - 1
  if (from >= SONG.length) return void res.writeHead(416, { 'content-range': `bytes */${SONG.length}` }).end('nothing there')
  res.writeHead(range ? 206 : 200, {
    'content-type': 'audio/flac',
    'content-length': to - from + 1,
    'accept-ranges': 'bytes',
    etag: '"v1"',
    'set-cookie': 'linked=1',
    ...(range && { 'content-range': `bytes ${from}-${to}/${SONG.length}` }),
  })
  res.end(req.method === 'HEAD' ? undefined : SONG.subarray(from, to + 1))
}

/** This server with one linked music service, whose songs and covers are answered by `media`. */
async function setup(media: Record<string, Answer>, streamUrls: Record<string, string> = {}) {
  const asked: Array<{ url: URL; headers: http.IncomingHttpHeaders; method: string }> = []
  const provider = await serve((req, res) => {
    const url = new URL(req.url!, 'http://x')
    asked.push({ url, headers: req.headers, method: req.method! })
    const json = (body: object, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (url.pathname === '/v1/providers') return json({ providers: [{ id: 'radio', name: 'Home Radio' }] })
    if (url.pathname === '/v1/resolve') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const name = (JSON.parse(body) as { url: string }).url.split('/').pop()!
        const streamUrl = streamUrls[name] ?? (`/v1/stream/${name}` in media ? `${provider}/v1/stream/${name}` : undefined)
        json(streamUrl ? { result: { title: name, streamUrl } } : {}, streamUrl ? 200 : 404)
      })
      return
    }
    const answer = media[url.pathname]
    if (!answer) return json({}, 404)
    if (url.searchParams.get('access_token') !== KEY) return json({}, 401)
    answer(req, res)
  })

  const s = makeServer()
  const cookie = await s.claim()
  const [owner] = await (await s.request('/api/users', { cookie })).json()
  const key = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Player', app: 'lmp' }, cookie })).json()
  const link = await (await s.request('/api/links', { body: { url: provider, token: KEY, kind: 'provider' }, cookie })).json()
  const origin = await s.listen()
  const song = (name: string, init: RequestInit = {}) =>
    fetch(`${origin}/v1/stream/linked?url=${encodeURIComponent(songUrl(name))}&access_token=${key.key}`, { redirect: 'manual', ...init })
  const cover = (path: string, init: RequestInit = {}) =>
    fetch(`${origin}/v1/artwork/x-${link.id}?p=${encodeURIComponent(path)}&access_token=${key.key}`, { redirect: 'manual', ...init })
  const timesAsked = (path: string) => asked.filter(({ url }) => url.pathname === path).length
  return { s, cookie, key, provider, asked, song, cover, timesAsked }
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
  expect(done()).toBe(true)
}

describe('songs of a linked service', () => {
  it('come through this server, without a trace of where they are from', async () => {
    const { song, provider, asked } = await setup({ '/v1/stream/a': sendSong })
    const res = await song('a')
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer()).equals(SONG)).toBe(true)
    expect(Object.fromEntries(res.headers)).toMatchObject({ 'content-type': 'audio/flac', 'content-length': '5000', 'accept-ranges': 'bytes', etag: '"v1"' })
    const seen = JSON.stringify([...res.headers])
    expect(seen).not.toContain(KEY)
    expect(seen).not.toContain(new URL(provider).host)
    expect(res.headers.get('set-cookie')).toBeNull()

    const sent = asked.at(-1)!
    expect(sent.url.searchParams.get('access_token')).toBe(KEY)
    expect(sent.headers['accept-encoding']).toBe('identity')
  })

  it('can be read in parts, and asked about without reading them', async () => {
    const { song, asked, timesAsked } = await setup({ '/v1/stream/a': sendSong })
    const part = await song('a', { headers: { range: 'bytes=100-199', 'if-range': '"v1"' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 100-199/5000')
    expect(Buffer.from(await part.arrayBuffer()).equals(SONG.subarray(100, 200))).toBe(true)
    expect(asked.at(-1)!.headers['if-range']).toBe('"v1"')

    const past = await song('a', { headers: { range: 'bytes=9000-' } })
    expect([past.status, past.headers.get('content-range'), await past.text()]).toEqual([416, 'bytes */5000', ''])

    const head = await song('a', { method: 'HEAD' })
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '5000'])
    expect(asked.at(-1)!.method).toBe('HEAD')
    // Where the song is was asked once, not for every part.
    expect(timesAsked('/v1/resolve')).toBe(1)
  })

  it('are looked up again when their address has run out', async () => {
    const streamUrls: Record<string, string> = {}
    const { song, provider } = await setup({ '/v1/stream/old': sendSong, '/v1/stream/new': sendSong }, streamUrls)
    streamUrls.a = `${provider}/v1/stream/old`
    expect((await song('a')).status).toBe(200)
    streamUrls.a = `${provider}/v1/stream/new`
    expect((await song('a')).status).toBe(200)
    const gone = await setup({ '/v1/stream/new': sendSong }, streamUrls)
    streamUrls.a = `${gone.provider}/v1/stream/old`
    expect((await gone.song('a')).status).toBe(404)
    streamUrls.a = `${gone.provider}/v1/stream/new`
    expect((await gone.song('a')).status).toBe(200)
  })

  it('stop with the key of the person listening', async () => {
    const { s, cookie, key, song, asked } = await setup({ '/v1/stream/a': sendSong })
    expect((await song('a')).status).toBe(200)
    await s.request(`/api/keys/${key.id}`, { method: 'DELETE', cookie })
    const before = asked.length
    expect((await song('a')).status).toBe(401)
    expect(asked).toHaveLength(before)
  })

  it('are only ever songs', async () => {
    const as = (type: string, status = 200): Answer => (_req, res) => void res.writeHead(status, { 'content-type': type }).end('<script>')
    const { song } = await setup({
      '/v1/stream/page': as('text/html'),
      '/v1/stream/playlist': as('audio/x-mpegurl'),
      '/v1/stream/broken': as('audio/flac', 500),
      '/v1/stream/refused': as('audio/flac', 403),
      '/v1/stream/missing': as('audio/flac', 404),
    })
    expect((await song('page')).status).toBe(502)
    expect((await song('playlist')).status).toBe(502)
    expect((await song('broken')).status).toBe(502)
    expect((await song('refused')).status).toBe(502)
    expect((await song('missing')).status).toBe(404)
    expect((await song('unknown')).status).toBe(404)
  })

  it('keep no wrong length when the service packs them anyway', async () => {
    const packed = gzipSync(SONG)
    const { song } = await setup({
      '/v1/stream/a': (_req, res) => void res.writeHead(200, { 'content-type': 'audio/flac', 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed),
    })
    const res = await song('a')
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('content-length')).toBeNull()
    expect(Buffer.from(await res.arrayBuffer()).equals(SONG)).toBe(true)
  })

  it('never make this server open another address on the home network', async () => {
    let reached = 0
    const other = await serve((req, res) => {
      reached++
      sendSong(req, res)
    })
    // The same machine under another private address, so only the host differs.
    const elsewhere = other.replace('127.0.0.1', '127.0.0.2')
    const { song } = await setup(
      { '/v1/stream/redirect': (_req, res) => void res.writeHead(302, { location: `${elsewhere}/x` }).end() },
      { echoed: `${elsewhere}/x`, sameHost: `${other}/x` },
    )
    expect((await song('echoed')).status).toBe(502)
    expect((await song('redirect')).status).toBe(502)
    expect(reached).toBe(0)
    expect((await song('sameHost')).status).toBe(200)
    expect(reached).toBe(1)
  })

  it("don't carry the key to another address", async () => {
    const urls: string[] = []
    const cdn = await serve((req, res) => {
      urls.push(req.url!)
      sendSong(req, res)
    })
    const { song } = await setup({}, { a: `${cdn}/file.flac` })
    expect((await song('a')).status).toBe(200)
    expect(urls).toEqual(['/file.flac'])
  })

  it('stop loading when the app goes away', async () => {
    let open = 0
    const endless: Answer = (_req, res) => {
      open++
      res.writeHead(200, { 'content-type': 'audio/flac' })
      const timer = setInterval(() => res.write(SONG), 5)
      res.on('close', () => {
        clearInterval(timer)
        open--
      })
    }
    const { song } = await setup({ '/v1/stream/a': endless })
    const leaving = new AbortController()
    const res = await song('a', { signal: leaving.signal })
    await res.body!.getReader().read()
    expect(open).toBe(1)
    leaving.abort()
    await until(() => open === 0)
  })

  it('stop being waited for when the app goes away first', async () => {
    let open = 0
    const silent: Answer = (_req, res) => {
      open++
      res.on('close', () => open--)
    }
    const { song } = await setup({ '/v1/stream/a': silent })
    const leaving = new AbortController()
    const waiting = song('a', { signal: leaving.signal }).catch(() => null)
    await until(() => open === 1)
    leaving.abort()
    await waiting
    await until(() => open === 0)
  })

  it('that break off end the answer, not the server', async () => {
    const breaking: Answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/flac', 'content-length': SONG.length })
      res.write(SONG.subarray(0, 1000), () => setTimeout(() => res.destroy(), 20))
    }
    const { song } = await setup({ '/v1/stream/a': breaking, '/v1/stream/b': sendSong })
    const res = await song('a')
    await expect(res.arrayBuffer()).rejects.toThrow()
    expect((await (await song('b')).arrayBuffer()).byteLength).toBe(5000)
  })
})

describe('covers of a linked service', () => {
  it('come through this server, and only as pictures', async () => {
    const as = (type: string, body: Buffer | string): Answer => (_req, res) => void res.writeHead(200, { 'content-type': type }).end(body)
    const { cover } = await setup({
      '/v1/artwork/a': as('application/x-odd', PNG),
      '/v1/artwork/svg': as('image/png', '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'),
      '/v1/artwork/huge': as('image/png', Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)])),
      '/v1/search': as('image/png', PNG),
    })
    const res = await cover('/v1/artwork/a?size=300')
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-length')]).toEqual([200, 'image/png', String(PNG.length)])
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
    const head = await cover('/v1/artwork/a', { method: 'HEAD' })
    expect([head.status, head.headers.get('content-length')]).toEqual([200, String(PNG.length)])

    expect((await cover('/v1/artwork/svg')).status).toBe(502)
    expect((await cover('/v1/artwork/huge')).status).toBe(502)
    expect((await cover('/v1/artwork/none')).status).toBe(404)
    expect((await cover('/v1/search')).status).toBe(404)
    expect((await cover('/v1/artwork/../search')).status).toBe(404)
  })
})
