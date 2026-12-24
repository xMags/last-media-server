import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { PasswordSignIn, limitKey } from '../src/auth/passwordSignIn.js'
import { albums, mediaFiles, titles, users } from '../src/db/schema.js'
import { redactPath } from '../src/http/errors.js'
import { isBrowsable } from '../src/library/folders.js'
import type { TagReader } from '../src/library/music.js'
import { walkFiles } from '../src/library/walk.js'
import { isPrivateAddress } from '../src/links/http.js'
import { readLibraryText } from '../src/media/libraryFile.js'
import { serveFile } from '../src/media/range.js'
import { type MetadataProvider, MetadataUnavailable } from '../src/metadata/provider.js'
import { fakeMetadata, setupLibraries, writeFile } from './fixtures.js'
import { makeServer } from './helpers.js'

describe('sign-in limits', () => {
  it('keys IPv6 addresses by their /64 and IPv4 as is', () => {
    expect(limitKey('203.0.113.9')).toBe('203.0.113.9')
    expect(limitKey('::ffff:203.0.113.9')).toBe('203.0.113.9')
    expect(limitKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(limitKey('2001:db8:1:2::ffff')).toBe('2001:db8:1:2::/64')
    expect(limitKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
  })

  it('counts guesses that arrive together, before any password is checked', async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const signIn = new PasswordSignIn(s.deps.db)
    const results = await Promise.all(Array.from({ length: 25 }, () => signIn.check('Dev', 'wrong guess', '203.0.113.9')))
    expect(results.filter((r) => !r.ok && r.retryAfter === 0)).toHaveLength(10)
    expect(results.filter((r) => !r.ok && r.retryAfter > 0)).toHaveLength(15)
  })

  describe('during a flood of guesses at one name', () => {
    /** Wrong passwords for `name`, one from each address, a few at a time as a flood arrives. */
    const flood = async (signIn: PasswordSignIn, name: string, addresses: string[]) => {
      let tried = 0
      for (let i = 0; i < addresses.length; i += 10) {
        const results = await Promise.all(addresses.slice(i, i + 10).map((address) => signIn.check(name, 'wrong guess', address)))
        tried += results.filter((r) => !r.ok && r.retryAfter === 0).length
      }
      return tried
    }
    const oneNetwork = Array.from({ length: 120 }, (_, i) => `203.0.113.${i}`)
    const manyNetworks = Array.from({ length: 450 }, (_, i) => `45.${Math.floor(i / 200)}.${i % 200}.7`)

    const twoPeople = async () => {
      const s = makeServer()
      await s.claim('Dev', 'correct horse')
      const passwordHash = s.deps.db.select().from(users).get()!.passwordHash
      s.deps.db.insert(users).values({ publicId: 'sam', name: 'Sam', role: 'member', passwordHash, createdAt: new Date() }).run()
      return new PasswordSignIn(s.deps.db)
    }
    const isIn = async (signIn: PasswordSignIn, name: string, address: string) => (await signIn.check(name, 'correct horse', address)).ok

    it('from a few networks, a new device elsewhere still gets in', async () => {
      const signIn = await twoPeople()
      expect(await flood(signIn, 'Dev', oneNetwork)).toBe(100)
      expect(await isIn(signIn, 'Dev', '203.0.113.200')).toBe(false)
      expect(await isIn(signIn, 'Dev', '192.0.2.50')).toBe(true)
      // Nobody else is affected, wherever they are.
      expect(await isIn(signIn, 'Sam', '203.0.113.201')).toBe(true)
      // The new network has a few tries, not a fresh limit.
      for (let i = 0; i < 3; i++) await signIn.check('Dev', 'a guess', `198.51.100.${i}`)
      expect(await isIn(signIn, 'Dev', '198.51.100.9')).toBe(false)
    }, 60_000)

    it('from very many networks, guessing stops, but not at home or where the person was before', async () => {
      const signIn = await twoPeople()
      expect(await isIn(signIn, 'Dev', '198.51.100.1')).toBe(true)
      expect(await isIn(signIn, 'Sam', '198.51.100.2')).toBe(true)
      expect(await flood(signIn, 'Dev', manyNetworks)).toBe(400)

      expect(await isIn(signIn, 'Dev', '192.0.2.50')).toBe(false)
      expect(await isIn(signIn, 'Dev', '198.51.100.1')).toBe(true)
      expect(await isIn(signIn, 'Dev', '192.168.1.20')).toBe(true)
      // Signing in as oneself doesn't lift the limit on guessing at another.
      expect(await isIn(signIn, 'Dev', '198.51.100.2')).toBe(false)
    }, 60_000)

    it('at a name nobody has, the limits are the same', async () => {
      const signIn = await twoPeople()
      expect(await flood(signIn, 'Nobody', oneNetwork)).toBe(100)
    }, 60_000)

    it('checks only so many passwords at once', async () => {
      const signIn = await twoPeople()
      const results = await Promise.all(manyNetworks.slice(0, 40).map((address) => signIn.check('Dev', 'wrong guess', address)))
      const waits = results.map((r) => (r.ok ? -1 : r.retryAfter))
      expect(waits.filter((wait) => wait === 0)).toHaveLength(20)
      expect(waits.filter((wait) => wait === 5)).toHaveLength(20)
      expect(await isIn(signIn, 'Dev', '192.0.2.50')).toBe(true)
    }, 60_000)
  })

  it('still limits each address at home', async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const signIn = new PasswordSignIn(s.deps.db)
    for (let i = 0; i < 10; i++) await signIn.check('Dev', 'a guess', '192.168.1.20')
    expect((await signIn.check('Dev', 'correct horse', '192.168.1.20')).ok).toBe(false)
  }, 60_000)

  it('takes back the count of a correct sign-in', async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const signIn = new PasswordSignIn(s.deps.db)
    for (let i = 0; i < 110; i++) expect((await signIn.check('Dev', 'correct horse', '198.51.100.1')).ok).toBe(true)
  }, 60_000)
})

describe('linked service addresses', () => {
  it.each([
    ['::ffff:7f00:1', true], ['::ffff:c0a8:101', true], ['0:0:0:0:0:ffff:a00:1', true], ['::7f00:1', true], ['::', true],
    ['::ffff:808:808', false], ['2606:4700::1111', false],
  ])('treats %s as private: %s', (ip, expected) => expect(isPrivateAddress(ip)).toBe(expected))
})

describe('folders the scanner and picker skip', () => {
  it.each([
    ['@eaDir', false], ['#recycle', false], ['$RECYCLE.BIN', false], ['.git', false], ['Windows', false],
    ['$uicideboy$', true], ['#1 Hits', true], ['@Home', true], ['~Archive', true], ['Films', true],
  ])('%s browsable: %s', (name, expected) => expect(isBrowsable(name)).toBe(expected))

  it('follows a linked file only when it stays inside the folder', async (ctx) => {
    const s = makeServer()
    const root = s.deps.env.mediaRoot
    const inside = writeFile(root, 'lib/real.mkv')
    const outside = writeFile(path.dirname(root), 'secret.txt')
    try {
      fs.symlinkSync(inside, path.join(root, 'lib', 'alias.mkv'), 'file')
      fs.symlinkSync(outside, path.join(root, 'lib', 'escape.mkv'), 'file')
    } catch {
      ctx.skip() // Windows without symlink rights.
    }
    const found: string[] = []
    for await (const f of walkFiles(path.join(root, 'lib'))) found.push(path.basename(f))
    expect(found.sort()).toEqual(['alias.mkv', 'real.mkv'])
  })

  it('keeps the files of a sub-folder that failed to open', async () => {
    const { s, root, cookie, movies } = await setupLibraries()
    const before = s.deps.db.select().from(mediaFiles).all().length
    const real = fsp.opendir.bind(fsp)
    const spy = vi.spyOn(fsp, 'opendir').mockImplementation(async (p, o) => {
      if (String(p).includes('The Long Harbour')) throw Object.assign(new Error('share went away'), { code: 'EIO' })
      return real(p, o)
    })
    try {
      await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
      await s.deps.scanner.whenIdle()
    } finally {
      spy.mockRestore()
    }
    expect(s.deps.db.select().from(mediaFiles).all().length).toBe(before)
    // A folder that is really gone is removed as before.
    fs.rmSync(path.join(root, 'movies', 'The Long Harbour (2019)'), { recursive: true })
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    expect(s.deps.db.select().from(mediaFiles).all().length).toBe(before - 1)
  })
})

describe('scan queue', () => {
  it('scans again when asked during a scan', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let probes = 0
    const { s, root, cookie, movies } = await setupLibraries()
    // Hold the next scan inside a probe, add a file, then ask again.
    s.deps.scanner['deps'].prober = async () => {
      probes++
      if (probes === 1) await gate
      return null
    }
    writeFile(root, 'movies/first.mkv')
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await vi.waitFor(() => expect(probes).toBe(1))
    writeFile(root, 'movies/zz-late.mkv')
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    release()
    await s.deps.scanner.whenIdle()
    const paths = s.deps.db.select({ p: mediaFiles.path }).from(mediaFiles).all().map((r) => path.basename(r.p))
    expect(paths).toContain('zz-late.mkv')
  })
})

describe('catalogue outages', () => {
  it('records nothing when the catalogue is down, and matches on the next scan', async () => {
    let down = true
    const flaky: MetadataProvider = {
      search: async (t, q) => {
        if (down) throw new MetadataUnavailable()
        return fakeMetadata.search(t, q)
      },
      get: async (t, id) => {
        if (down) throw new MetadataUnavailable()
        return fakeMetadata.get(t, id)
      },
    }
    const s = makeServer({ metadata: flaky })
    writeFile(s.deps.env.mediaRoot, 'movies/The Long Harbour (2019)/The Long Harbour (2019).mkv', 5000)
    const cookie = await s.claim()
    const lib = await (await s.request('/api/libraries', { body: { name: 'Films', kind: 'movies', folders: ['movies'] }, cookie })).json()
    await s.deps.scanner.whenIdle()
    expect(s.deps.db.select().from(titles).get()).toMatchObject({ imdbId: null, metaCheckedAt: null })
    expect(s.deps.db.select().from(mediaFiles).get()?.problem).toBeNull()
    down = false
    await s.request(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    expect(s.deps.db.select().from(titles).get()?.imdbId).toBe('tt1111111')
  })
})

describe('music covers', () => {
  it('gives disc folders the cover of the album folder above them', async () => {
    const reader: TagReader = async (file) =>
      ({ common: { title: path.basename(file), artist: 'Band', album: 'Double', trackNumber: 1 }, format: { duration: 60 } }) as never
    const s = makeServer({ tagReader: reader })
    const root = s.deps.env.mediaRoot
    writeFile(root, 'music/Band/Double/CD1/01.flac', 3000)
    writeFile(root, 'music/Band/Double/CD2/01.flac', 3000)
    writeFile(root, 'music/Band/Double/cover.jpg', 30)
    const cookie = await s.claim()
    await s.request('/api/libraries', { body: { name: 'Music', kind: 'music', folders: ['music'] }, cookie })
    await s.deps.scanner.whenIdle()
    const album = s.deps.db.select().from(albums).get()
    expect(album?.coverPath).toBe(path.join(root, 'music/Band/Double/cover.jpg'))
  })
})

describe('request size limits', () => {
  it('refuses oversized Subsonic and Halo bodies before reading them', async () => {
    const s = makeServer()
    const sub = await s.request('/rest/ping.view', { method: 'POST', body: 'u=a&p=b&x=' + 'a'.repeat(70 * 1024), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect(sub.status).toBe(413)
    const halo = await s.request('/halo/library', { method: 'PUT', body: 'x'.repeat(9 * 1024 * 1024) })
    expect(halo.status).toBe(413)
  })
})

describe('second review', () => {
  it("doesn't let one correct sign-in wipe an address's failed guesses", async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const signIn = new PasswordSignIn(s.deps.db)
    const ip = '203.0.113.20'
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) await signIn.check('Dev', 'wrong guess', ip)
      await signIn.check('Dev', 'correct horse', ip)
    }
    // 12 failures counted despite three correct sign-ins in between.
    expect((await signIn.check('Dev', 'correct horse', ip)).ok).toBe(false)
  })

  it('notices a password changed while a sign-in was being checked', async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const signIn = new PasswordSignIn(s.deps.db)
    const checked = await signIn.check('Dev', 'correct horse', '198.51.100.7')
    if (!checked.ok) throw new Error('sign-in failed')
    expect(signIn.stillCurrent(checked.user)).toBe(true)
    s.deps.db.update(users).set({ passwordHash: 'changed' }).where(eq(users.id, checked.user.id)).run()
    expect(signIn.stillCurrent(checked.user)).toBe(false)
  })

  it('keeps keys and tokens out of logged paths', () => {
    expect(redactPath('/addon/lms_abcdefghijklmnop/stream/movie/tt1.json')).toBe('/addon/…/stream/movie/tt1.json')
    expect(redactPath('/media/f/AbCdEfGh12345678/aVeryLongSignedTokenValue_1234567890/x.mkv')).toBe('/media/f/AbCdEfGh12345678/…/x.mkv')
    expect(redactPath('/api/libraries')).toBe('/api/libraries')
  })

  it('refuses inherited names as settings', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const res = await s.request('/api/settings', { method: 'PATCH', body: { toString: 1 }, cookie })
    expect(res.status).toBe(400)
  })

  it('reads add-on search text exactly as sent', async () => {
    const { s, cookie, movies, root } = await setupLibraries()
    writeFile(root, 'movies/Tom & Jerry (2021)/Tom & Jerry (2021).mkv', 3000)
    writeFile(root, 'movies/Tom Sawyer (2020)/Tom Sawyer (2020).mkv', 3000)
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: 'Halo', app: 'halo' }, cookie })).json()
    const res = await (await s.request(`/addon/${key}/catalog/movie/lib-${movies.id}/search=Tom%20%26%20Jerry.json`)).json()
    expect(res.metas.map((m: { name: string }) => m.name)).toEqual(['Tom & Jerry'])
  })

  it('stops serving a linked file re-pointed outside its library after the scan', async (ctx) => {
    const { s, root, cookie, movies } = await setupLibraries()
    const target = writeFile(root, 'movies/Real Film (2020)/Real Film (2020).mkv', 2000)
    const link = path.join(root, 'movies', 'Linked Film (2020).mkv')
    try {
      fs.symlinkSync(target, link, 'file')
    } catch {
      ctx.skip()
    }
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    const row = s.deps.db.select().from(mediaFiles).where(eq(mediaFiles.path, link)).get()
    expect(row).toBeDefined()
    const within = { mediaRoot: root, folders: [path.join(root, 'movies')] }
    const statusOf = async (file: string) => (await serveFile(file, { method: 'HEAD', range: undefined, within })).status
    expect(await statusOf(link)).toBe(200)

    const secret = writeFile(path.dirname(root), 'config-secret.mkv', 100)
    const otherLibrary = writeFile(root, 'tv/Northbound/Private.S01E01.mkv', 100)
    for (const elsewhere of [secret, otherLibrary]) {
      fs.rmSync(link)
      fs.symlinkSync(elsewhere, link, 'file')
      expect(await statusOf(link)).toBe(404)
      expect(await readLibraryText(link, within, 100)).toBeNull()
    }
    expect(await statusOf(target)).toBe(200)
  })

  it('serves nothing from a library folder that now leads out of the media folder', async (ctx) => {
    const root = makeServer().deps.env.mediaRoot
    const outside = path.dirname(writeFile(path.dirname(root), 'config/secret.txt', 100))
    const folder = path.join(root, 'movies')
    try {
      fs.symlinkSync(outside, folder, 'junction')
    } catch {
      ctx.skip()
    }
    expect(await readLibraryText(path.join(folder, 'secret.txt'), { mediaRoot: root, folders: [folder] }, 100)).toBeNull()
  })

  it('leaves a link into another library out of the scan', async (ctx) => {
    const { s, root, cookie, movies } = await setupLibraries()
    const link = path.join(root, 'movies', 'Private Film (2020).mkv')
    try {
      fs.symlinkSync(writeFile(root, 'tv/Northbound/Private.S01E01.mkv', 2000), link, 'file')
    } catch {
      ctx.skip()
    }
    await s.request(`/api/libraries/${movies.id}/scan`, { method: 'POST', body: {}, cookie })
    await s.deps.scanner.whenIdle()
    expect(s.deps.db.select().from(mediaFiles).where(eq(mediaFiles.path, link)).get()).toBeUndefined()
  })
})

describe('connect-time address check', () => {
  it('refuses home addresses, by name or number, when only public ones are allowed', async () => {
    const http = await import('node:http')
    const server = http.createServer((_q, r) => r.end('{"ok":true}'))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    try {
      const { publicOnlyFetch } = await import('../src/links/http.js')
      await expect(publicOnlyFetch(`http://127.0.0.1:${port}/`)).rejects.toThrow('private network')
      // "localhost" passes any check on the name; the address it resolves to is refused as the socket opens.
      await expect(publicOnlyFetch(`http://localhost:${port}/`)).rejects.toThrow()
      // A service the owner linked on the home network itself still works.
      const { fetchJson } = await import('../src/links/http.js')
      expect(await fetchJson(`http://127.0.0.1:${port}/`)).toEqual({ ok: true })
    } finally {
      server.close()
    }
  })
})

describe('where a linked service was when it was linked', () => {
  const MANIFEST = { id: 'org.home', name: 'Home add-on', types: ['movie'], resources: ['stream'], catalogs: [] }

  /** An add-on on this machine, linked by a name that `resolve` looks up; the socket itself always gets the real address. */
  async function linkedAt(resolve: () => Promise<string[]>, onHomeNetwork: boolean | null) {
    const http = await import('node:http')
    const { linkedServices } = await import('../src/db/schema.js')
    let asked = 0
    const addon = http.createServer((_q, r) => {
      asked++
      r.end(JSON.stringify({ ...MANIFEST, streams: [{ url: 'https://cdn.test/film.mkv' }] }))
    })
    await new Promise<void>((r) => addon.listen(0, '127.0.0.1', r))
    const url = `http://localhost:${(addon.address() as { port: number }).port}`

    const s = makeServer({ resolve })
    s.deps.db.insert(linkedServices).values({ publicId: 'L1nkHome00000001', kind: 'addon', name: 'Home', url, manifest: JSON.stringify(MANIFEST), onHomeNetwork, createdAt: new Date() }).run()
    const streams = await s.deps.links.addonStreams('movie', 'tt1111111', { origin: 'http://lms.test', keyPublicId: 'k' })
    addon.close()
    return { asked, streams, saved: s.deps.db.select().from(linkedServices).get()! }
  }

  it('is kept: one linked as public never reaches the home network', async () => {
    const { asked, streams, saved } = await linkedAt(async () => ['127.0.0.1'], false)
    expect({ asked, streams }).toEqual({ asked: 0, streams: [] })
    expect(saved.lastError).toMatch(/leads to a private network/)
  })

  it('is kept: one linked at home stays reachable', async () => {
    const { asked, streams } = await linkedAt(async () => ['93.184.216.34'], true)
    expect(asked).toBe(1)
    expect(streams).toHaveLength(1)
  })

  it.each([
    ['at home', '127.0.0.1', true, 1],
    ['public', '93.184.216.34', false, 0],
  ])('is worked out once for a service linked before it was kept: %s', async (_name, address, onHomeNetwork, asked) => {
    const found = await linkedAt(async () => [address], null)
    expect(found.saved.onHomeNetwork).toBe(onHomeNetwork)
    expect(found.asked).toBe(asked)
  })
})

describe('revocation races', () => {
  it("drops a token saved for a grant that a revocation already removed", async () => {
    const s = makeServer()
    const { OidcStore } = await import('../src/oidc/adapter.js')
    const store = new OidcStore(s.deps.db, s.deps.secret)
    const grants = store.adapter('Grant')
    const tokens = store.adapter('AccessToken')
    const iat = Math.floor(Date.now() / 1000) - 60
    await grants.upsert('g1', { accountId: 'acct', iat }, 3600)
    // A refresh loaded the grant, then the password changed before it saved its token.
    store.revokeAccount('acct')
    await tokens.upsert('t1', { accountId: 'acct', grantId: 'g1', iat }, 3600)
    await grants.upsert('g1', { accountId: 'acct', iat }, 3600)
    expect(await tokens.find('t1')).toBeUndefined()
    expect(await grants.find('g1')).toBeUndefined()
    // A new sign-in afterwards works as normal.
    const later = Math.floor(Date.now() / 1000) + 5
    await grants.upsert('g2', { accountId: 'acct', iat: later }, 3600)
    await tokens.upsert('t2', { accountId: 'acct', grantId: 'g2', iat: later }, 3600)
    expect(await tokens.find('t2')).toBeDefined()
  })

  it('honours If-Range only while the file is unchanged', async () => {
    const { mediaRoot } = makeServer().deps.env
    const file = writeFile(mediaRoot, 'clip.mkv', 1000)
    const base = { method: 'GET', range: 'bytes=0-9', within: { mediaRoot, folders: [mediaRoot] } }
    const lm = fs.statSync(file).mtime.toUTCString()
    expect((await serveFile(file, { ...base, ifRange: lm })).status).toBe(206)
    expect((await serveFile(file, { ...base, ifRange: 'Mon, 01 Jan 2001 00:00:00 GMT' })).status).toBe(200)
  })
})
