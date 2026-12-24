import { describe, expect, it } from 'vitest'
import { resolveKey } from '../src/auth/keys.js'
import { libraries } from '../src/db/schema.js'
import { makeServer } from './helpers.js'

describe('users', () => {
  it('needs the owner signed in', async () => {
    const s = makeServer()
    await s.claim()
    expect((await s.request('/api/users')).status).toBe(401)
    expect((await s.request('/api/keys')).status).toBe(401)
  })

  it('creates, renames and removes members; names are unique ignoring case', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const created = await s.request('/api/users', { body: { name: 'Maya' }, cookie })
    expect(created.status).toBe(201)
    const maya = await created.json()
    expect(maya).toMatchObject({ name: 'Maya', role: 'member', allLibraries: true, keyCount: 0 })
    expect(maya.id).toMatch(/^[0-9A-Za-z]{16}$/)

    expect((await s.request('/api/users', { body: { name: 'maya' }, cookie })).status).toBe(409)

    const renamed = await s.request(`/api/users/${maya.id}`, { method: 'PATCH', body: { name: 'Maya R', allLibraries: false }, cookie })
    expect(await renamed.json()).toMatchObject({ name: 'Maya R', allLibraries: false })

    expect((await s.request(`/api/users/${maya.id}`, { method: 'DELETE', cookie })).status).toBe(204)
    const list = await (await s.request('/api/users', { cookie })).json()
    expect(list.map((u: { name: string }) => u.name)).toEqual(['Dev'])
  })

  it("changes only a member's libraries", async () => {
    const s = makeServer()
    const cookie = await s.claim()
    s.deps.db.insert(libraries).values({ publicId: 'films', name: 'Films', kind: 'movies', createdAt: new Date() }).run()
    const member = await (await s.request('/api/users', { body: { name: 'Sam', allLibraries: false }, cookie })).json()

    const given = await s.request(`/api/users/${member.id}`, { method: 'PATCH', body: { libraryIds: ['films'] }, cookie })
    expect(given.status).toBe(200)
    expect(await given.json()).toMatchObject({ name: 'Sam', allLibraries: false, libraryIds: ['films'] })
    const taken = await s.request(`/api/users/${member.id}`, { method: 'PATCH', body: { libraryIds: [] }, cookie })
    expect(await taken.json()).toMatchObject({ libraryIds: [] })
  })

  it("won't remove the owner or limit the owner's libraries", async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    expect((await s.request(`/api/users/${owner.id}`, { method: 'DELETE', cookie })).status).toBe(400)
    expect((await s.request(`/api/users/${owner.id}`, { method: 'PATCH', body: { allLibraries: false }, cookie })).status).toBe(400)
  })
})

describe('access keys', () => {
  it('shows the key once, stores only its hash, and revokes it', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const [owner] = await (await s.request('/api/users', { cookie })).json()

    const res = await s.request('/api/keys', { body: { userId: owner.id, label: 'Desktop', app: 'halo' }, cookie })
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created.key).toMatch(/^lms_[0-9A-Za-z]{32}$/)
    expect(created.last4).toBe(created.key.slice(-4))

    const list = await (await s.request('/api/keys', { cookie })).json()
    expect(list).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain(created.key)

    expect(resolveKey(s.deps.db, created.key, 'halo', new Date())?.user.name).toBe('Dev')
    expect(resolveKey(s.deps.db, 'lms_' + 'x'.repeat(32), 'halo', new Date())).toBeNull()
    expect(resolveKey(s.deps.db, 'garbage', 'halo', new Date())).toBeNull()

    expect((await s.request(`/api/keys/${created.id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(resolveKey(s.deps.db, created.key, 'halo', new Date())).toBeNull()
  })

  it('opens only the app a key was made for', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    const opens = async (app: string) => {
      const { key } = await (await s.request('/api/keys', { body: { userId: owner.id, label: app, app }, cookie })).json()
      const headers = { authorization: `Bearer ${key}` }
      const subsonic = await (await s.request(`/rest/ping?apiKey=${key}&f=json`)).json()
      return {
        halo: (await s.request(`/addon/${key}/manifest.json`)).status === 200,
        provider: (await s.request('/v1/providers', { headers })).status === 200,
        account: (await s.request('/v1/music/library', { headers })).status === 200,
        playback: (await s.request('/player/v1/home', { headers })).status === 200,
        subsonic: subsonic['subsonic-response'].status === 'ok',
      }
    }
    const nothing = { halo: false, provider: false, account: false, playback: false, subsonic: false }
    expect(await opens('halo')).toEqual({ ...nothing, halo: true })
    expect(await opens('lmp')).toEqual({ ...nothing, provider: true, account: true, playback: true })
    expect(await opens('subsonic')).toEqual({ ...nothing, subsonic: true })
    expect(Object.values(await opens('any'))).toEqual([true, true, true, true, true])
  })

  it("removing a user removes that user's keys", async () => {
    const s = makeServer()
    const cookie = await s.claim()
    const sam = await (await s.request('/api/users', { body: { name: 'Sam' }, cookie })).json()
    const { key } = await (await s.request('/api/keys', { body: { userId: sam.id, label: 'TV', app: 'any' }, cookie })).json()
    expect(resolveKey(s.deps.db, key, 'halo', new Date())).not.toBeNull()
    await s.request(`/api/users/${sam.id}`, { method: 'DELETE', cookie })
    expect(resolveKey(s.deps.db, key, 'halo', new Date())).toBeNull()
  })

  it('rejects unknown apps and users', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    expect((await s.request('/api/keys', { body: { userId: 'nope', label: 'x', app: 'halo' }, cookie })).status).toBe(404)
    const [owner] = await (await s.request('/api/users', { cookie })).json()
    expect((await s.request('/api/keys', { body: { userId: owner.id, label: 'x', app: 'winamp' }, cookie })).status).toBe(400)
  })
})

describe('health', () => {
  it('answers without signing in', async () => {
    const s = makeServer()
    const res = await s.request('/health')
    expect(await res.json()).toMatchObject({ ok: true })
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  })
})
