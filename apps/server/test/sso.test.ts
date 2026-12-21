import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SsoFetch } from '../src/auth/sso.js'
import { settings } from '../src/db/schema.js'
import { type TestResponse, makeServer, sessionCookie } from './helpers.js'

const ISSUER = 'https://idp.test/realm'
const CLIENT_ID = 'lms'
const CLIENT_SECRET = 'provider-secret'

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url')

interface Grant { sub: string; email: string; nonce: string; challenge: string; redirectUri: string }

/**
 * A small OpenID Connect provider: discovery, keys, and a token endpoint that
 * checks the client secret, the return address and PKCE like a real one, and
 * signs RS256 ID tokens. `authorize` stands in for the person signing in.
 */
function fakeProvider() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
  const codes = new Map<string, Grant>()
  let nonceOverride: string | null = null
  let requests = 0

  const idToken = (claims: Record<string, unknown>) => {
    const head = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))
    const body = b64url(JSON.stringify(claims))
    return `${head}.${body}.${b64url(sign('sha256', Buffer.from(`${head}.${body}`), privateKey))}`
  }

  const fetch: SsoFetch = async (url, init) => {
    requests++
    const u = new URL(url)
    if (u.pathname === '/realm/.well-known/openid-configuration') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      })
    }
    if (u.pathname === '/realm/jwks') return Response.json({ keys: [jwk] })
    if (u.pathname === '/realm/token') {
      // client_secret_basic: base64 of the form-encoded id and secret (RFC 6749 section 2.3.1).
      const auth = new Headers(init.headers).get('authorization') ?? ''
      const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':').map((v) => decodeURIComponent(v.replace(/\+/g, ' ')))
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) {
        return Response.json({ error: 'invalid_client' }, { status: 401 })
      }
      const form = new URLSearchParams(init.body as string | URLSearchParams)
      const grant = codes.get(form.get('code') ?? '')
      codes.delete(form.get('code') ?? '')
      const verifier = form.get('code_verifier') ?? ''
      if (!grant || grant.redirectUri !== form.get('redirect_uri') || b64url(createHash('sha256').update(verifier).digest()) !== grant.challenge) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      const now = Math.floor(Date.now() / 1000)
      const id_token = idToken({ iss: ISSUER, sub: grant.sub, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: nonceOverride ?? grant.nonce, email: grant.email })
      return Response.json({ access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token })
    }
    return new Response('not found', { status: 404 })
  }

  /** The person signs in at the provider; returns the query the provider sends them back with. */
  const authorize = (location: string, sub: string, email = `${sub}@example.com`) => {
    const url = new URL(location)
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`)
    const p = url.searchParams
    expect(p.get('client_id')).toBe(CLIENT_ID)
    expect(p.get('code_challenge_method')).toBe('S256')
    expect(p.get('scope')).toContain('openid')
    const code = b64url(Buffer.from(`${sub}-${codes.size}-${Math.random()}`))
    codes.set(code, { sub, email, nonce: p.get('nonce') ?? '', challenge: p.get('code_challenge') ?? '', redirectUri: p.get('redirect_uri') ?? '' })
    return { query: `?code=${code}&state=${encodeURIComponent(p.get('state') ?? '')}`, redirectUri: p.get('redirect_uri') }
  }

  return {
    fetch,
    authorize,
    useWrongNonce: () => { nonceOverride = 'not-the-nonce' },
    get requests() { return requests },
  }
}

function setup() {
  const idp = fakeProvider()
  const s = makeServer({ ssoFetch: idp.fetch })
  return { s, idp }
}

async function enable(s: ReturnType<typeof makeServer>, owner: string) {
  const res = await s.request('/api/sso/config', { method: 'PUT', cookie: owner, body: { enabled: true, issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, label: 'Test ID' } })
  expect(res.status).toBe(200)
}

async function addMember(s: ReturnType<typeof makeServer>, owner: string, name: string) {
  return (await (await s.request('/api/users', { body: { name }, cookie: owner })).json()) as { id: string }
}

async function invite(s: ReturnType<typeof makeServer>, owner: string, userId: string): Promise<string> {
  const res = await s.request(`/api/users/${userId}/invite`, { method: 'POST', body: {}, cookie: owner })
  expect(res.status).toBe(201)
  return (await res.json()).token
}

const flowCookie = (res: TestResponse) => {
  const m = /lms_sso=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')
  return m ? `lms_sso=${m[1]}` : ''
}

/** Runs a whole sign-in; returns where the server sent the browser, and the session cookie if one was set. */
async function signIn(s: ReturnType<typeof makeServer>, idp: ReturnType<typeof fakeProvider>, sub: string, opts: { invite?: string; tamperState?: boolean; email?: string } = {}) {
  const start = await s.request(`/api/sso/start${opts.invite ? `?invite=${opts.invite}` : ''}`)
  expect(start.status).toBe(302)
  const location = start.headers.get('location') ?? ''
  if (location.startsWith('/')) return { location, cookie: null }
  const { query, redirectUri } = idp.authorize(location, sub, opts.email)
  expect(redirectUri).toBe('http://lms.test/api/sso/callback')
  const q = opts.tamperState ? query.replace(/state=[^&]+/, 'state=forged') : query
  const back = await s.request(`/api/sso/callback${q}`, { cookie: flowCookie(start) })
  expect(back.status).toBe(302)
  const set = back.headers.get('set-cookie') ?? ''
  return { location: back.headers.get('location'), cookie: /lms_session=/.test(set) ? sessionCookie(back) : null }
}

describe('single sign-on setup', () => {
  it('tests the provider before saving and never sends the secret back', async () => {
    const { s } = setup()
    const owner = await s.claim()
    const bad = await s.request('/api/sso/config', { method: 'PUT', cookie: owner, body: { enabled: true, issuer: 'https://idp.test/nope', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, label: 'Test ID' } })
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('sso_provider')
    expect((await (await s.request('/api/sso')).json()).enabled).toBe(false)

    await enable(s, owner)
    const view = await (await s.request('/api/sso/config', { cookie: owner })).json()
    expect(view).toMatchObject({ enabled: true, issuer: ISSUER, clientId: CLIENT_ID, clientSecretSet: true, label: 'Test ID', redirectUris: ['http://lms.test/api/sso/callback'] })
    expect(JSON.stringify(view)).not.toContain(CLIENT_SECRET)
    expect(JSON.stringify(await (await s.request('/api/settings', { cookie: owner })).json())).not.toMatch(/sso/i)
    // Sealed at rest.
    expect(JSON.stringify(s.deps.db.select().from(settings).all())).not.toContain(CLIENT_SECRET)
    expect(await (await s.request('/api/sso')).json()).toEqual({ enabled: true, label: 'Test ID' })
  })

  it('keeps sign-on settings out of the general settings route', async () => {
    const { s } = setup()
    const owner = await s.claim()
    const res = await s.request('/api/settings', { method: 'PATCH', cookie: owner, body: { ssoEnabled: true } })
    expect(res.status).toBe(400)
  })

  it('needs the owner to change it', async () => {
    const { s } = setup()
    await s.claim()
    expect((await s.request('/api/sso/config')).status).toBe(401)
  })
})

/** The owner links their own provider account from Settings; returns where the server sent the browser. */
async function linkOwner(s: ReturnType<typeof makeServer>, idp: ReturnType<typeof fakeProvider>, sub: string, cookie: string | undefined) {
  const start = await s.request('/api/sso/start?link=owner', cookie ? { cookie } : {})
  expect(start.status).toBe(302)
  const location = start.headers.get('location') ?? ''
  if (location.startsWith('/')) return location
  const { query } = idp.authorize(location, sub)
  // The provider's redirect is cross-site: the SameSite=Strict session cookie doesn't come back.
  const back = await s.request(`/api/sso/callback${query}`, { cookie: flowCookie(start) })
  expect(back.status).toBe(302)
  expect(back.headers.get('set-cookie') ?? '').not.toMatch(/lms_session=/)
  return back.headers.get('location')
}

describe('owner account link', () => {
  it('links the signed-in owner, for apps only, and unlinks', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    expect((await (await s.request('/api/sso/config', { cookie: owner })).json()).ownerLink).toEqual({ linked: false, email: null })

    expect(await linkOwner(s, idp, 'boss-sub', undefined)).toBe('/')
    expect(await linkOwner(s, idp, 'boss-sub', owner)).toBe('/settings?sso_link=linked')
    expect((await (await s.request('/api/sso/config', { cookie: owner })).json()).ownerLink).toEqual({ linked: true, email: 'boss-sub@example.com' })

    // The console keeps the owner on their password.
    expect(await signIn(s, idp, 'boss-sub')).toEqual({ location: '/?sso_error=owner_password', cookie: null })

    expect((await s.request('/api/sso/link', { method: 'DELETE', cookie: owner })).status).toBe(204)
    expect((await (await s.request('/api/sso/config', { cookie: owner })).json()).ownerLink).toEqual({ linked: false, email: null })
  })

  it("won't take an account a member already uses", async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const maya = await addMember(s, owner, 'Maya')
    await signIn(s, idp, 'maya-sub', { invite: await invite(s, owner, maya.id) })
    expect(await linkOwner(s, idp, 'maya-sub', owner)).toBe('/settings?sso_link=account_in_use')
  })

  it('needs the owner to unlink', async () => {
    const { s } = setup()
    await s.claim()
    expect((await s.request('/api/sso/link', { method: 'DELETE' })).status).toBe(401)
  })
})

describe('invite-only sign-in', () => {
  it('binds the account through the invite, then signs in with the provider alone', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const maya = await addMember(s, owner, 'Maya')
    const token = await invite(s, owner, maya.id)

    const info = await (await s.request(`/api/sso/invite/${token}`)).json()
    expect(info).toMatchObject({ name: 'Maya', label: 'Test ID', enabled: true })

    const first = await signIn(s, idp, 'maya-sub', { invite: token, email: 'maya@example.com' })
    expect(first.location).toBe('/')
    expect(first.cookie).not.toBeNull()
    expect(await (await s.request('/api/auth/me', { cookie: first.cookie! })).json()).toEqual({ name: 'Maya', role: 'member' })

    // The invite is spent.
    expect((await s.request(`/api/sso/invite/${token}`)).status).toBe(404)
    const users = await (await s.request('/api/users', { cookie: owner })).json()
    expect(users.find((u: { name: string }) => u.name === 'Maya')).toMatchObject({ sso: { linked: true, email: 'maya@example.com' }, inviteExpiresAt: null })

    const again = await signIn(s, idp, 'maya-sub')
    expect(again.location).toBe('/')
    expect(again.cookie).not.toBeNull()
  })

  it('refuses accounts nobody invited', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const res = await signIn(s, idp, 'stranger')
    expect(res).toEqual({ location: '/?sso_error=not_invited', cookie: null })
  })

  it('uses each invite once and refuses expired ones', async () => {
    let now = new Date('2027-01-01T00:00:00Z')
    const idp = fakeProvider()
    const s = makeServer({ ssoFetch: idp.fetch, now: () => now })
    const owner = await s.claim()
    await enable(s, owner)
    const sam = await addMember(s, owner, 'Sam')
    const token = await invite(s, owner, sam.id)
    expect((await signIn(s, idp, 'sam-sub', { invite: token })).location).toBe('/')
    expect((await signIn(s, idp, 'other-sub', { invite: token })).location).toBe('/?sso_error=invite_invalid')

    const late = await invite(s, owner, sam.id)
    now = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000)
    expect((await signIn(s, idp, 'sam-sub', { invite: late })).location).toBe('/?sso_error=invite_invalid')
  })

  it("won't bind one provider account to two people", async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const a = await addMember(s, owner, 'Ana')
    const b = await addMember(s, owner, 'Ben')
    await signIn(s, idp, 'shared-sub', { invite: await invite(s, owner, a.id) })
    const res = await signIn(s, idp, 'shared-sub', { invite: await invite(s, owner, b.id) })
    expect(res).toEqual({ location: '/?sso_error=account_in_use', cookie: null })
  })

  it('refuses a forged state, a wrong nonce and a tampered flow cookie', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const m = await addMember(s, owner, 'Mo')
    await signIn(s, idp, 'mo-sub', { invite: await invite(s, owner, m.id) })

    expect((await signIn(s, idp, 'mo-sub', { tamperState: true })).location).toBe('/?sso_error=provider_refused')

    const start = await s.request('/api/sso/start')
    const { query } = idp.authorize(start.headers.get('location')!, 'mo-sub')
    const forgedCookie = flowCookie(start).replace(/.{6}$/, 'AAAAAA')
    const back = await s.request(`/api/sso/callback${query}`, { cookie: forgedCookie })
    expect(back.headers.get('location')).toBe('/?sso_error=expired')
    expect((await s.request(`/api/sso/callback${query}`)).headers.get('location')).toBe('/?sso_error=expired')

    idp.useWrongNonce()
    expect((await signIn(s, idp, 'mo-sub')).location).toBe('/?sso_error=provider_refused')
  })

  it('turning sign-on off ends member sessions but keeps their keys', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const m = await addMember(s, owner, 'Lu')
    const { cookie } = await signIn(s, idp, 'lu-sub', { invite: await invite(s, owner, m.id) })
    const key = await (await s.request('/api/me/keys', { body: { label: 'Phone', app: 'lmp' }, cookie: cookie! })).json()

    await s.request('/api/sso/config', { method: 'PUT', cookie: owner, body: { enabled: false, issuer: ISSUER, clientId: CLIENT_ID, label: 'Test ID' } })
    expect((await s.request('/api/auth/me', { cookie: cookie! })).status).toBe(401)
    expect((await s.request('/api/auth/me', { cookie: owner })).status).toBe(200)
    expect((await signIn(s, idp, 'lu-sub')).location).toBe('/?sso_error=disabled')
    const keys = await (await s.request('/api/keys', { cookie: owner })).json()
    expect(keys.map((k: { id: string }) => k.id)).toContain(key.id)
  })

  it('changing the provider unlinks everyone', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const m = await addMember(s, owner, 'Kit')
    await signIn(s, idp, 'kit-sub', { invite: await invite(s, owner, m.id) })
    // Turned off while pointing elsewhere, so no discovery runs and the save goes through.
    const moved = await s.request('/api/sso/config', { method: 'PUT', cookie: owner, body: { enabled: false, issuer: 'https://idp.test/other', clientId: CLIENT_ID, label: 'Test ID' } })
    expect(moved.status).toBe(200)
    const users = await (await s.request('/api/users', { cookie: owner })).json()
    expect(users.find((u: { name: string }) => u.name === 'Kit').sso.linked).toBe(false)
  })

  it('the owner can unlink a member, which signs them out', async () => {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const m = await addMember(s, owner, 'Ola')
    const { cookie } = await signIn(s, idp, 'ola-sub', { invite: await invite(s, owner, m.id) })
    expect((await s.request(`/api/users/${m.id}/identity`, { method: 'DELETE', cookie: owner })).status).toBe(204)
    expect((await s.request('/api/auth/me', { cookie: cookie! })).status).toBe(401)
    expect((await signIn(s, idp, 'ola-sub')).location).toBe('/?sso_error=not_invited')
  })

  it("doesn't invite the owner", async () => {
    const { s } = setup()
    const owner = await s.claim()
    const [me] = await (await s.request('/api/users', { cookie: owner })).json()
    expect((await s.request(`/api/users/${me.id}/invite`, { method: 'POST', body: {}, cookie: owner })).status).toBe(400)
  })
})

describe("a member's own page", () => {
  async function member() {
    const { s, idp } = setup()
    const owner = await s.claim()
    await enable(s, owner)
    const m = await addMember(s, owner, 'Ivy')
    const { cookie } = await signIn(s, idp, 'ivy-sub', { invite: await invite(s, owner, m.id) })
    return { s, owner, cookie: cookie!, memberId: m.id }
  }

  it('reaches only its own keys, not the owner console', async () => {
    const { s, owner, cookie } = await member()
    for (const p of ['/api/users', '/api/keys', '/api/settings', '/api/libraries', '/api/overview', '/api/sso/config']) {
      const res = await s.request(p, { cookie })
      expect(res.status, p).toBe(403)
    }
    const created = await s.request('/api/me/keys', { body: { label: 'TV', app: 'halo' }, cookie })
    expect(created.status).toBe(201)
    const { key, id } = await created.json()
    expect(key).toMatch(/^lms_/)
    const mine = await (await s.request('/api/me', { cookie })).json()
    expect(mine).toMatchObject({ name: 'Ivy', role: 'member', keyLimit: 25 })
    expect(mine.keys.map((k: { id: string }) => k.id)).toEqual([id])
    expect(JSON.stringify(mine)).not.toContain(key)

    // Someone else's key can't be revoked from here.
    const [ownerUser] = await (await s.request('/api/users', { cookie: owner })).json()
    const ownersKey = await (await s.request('/api/keys', { body: { userId: ownerUser.id, label: 'Desk', app: 'any' }, cookie: owner })).json()
    expect((await s.request(`/api/me/keys/${ownersKey.id}`, { method: 'DELETE', cookie })).status).toBe(404)
    expect((await s.request(`/api/me/keys/${id}`, { method: 'DELETE', cookie })).status).toBe(204)
  })

  it('stops at the key limit', async () => {
    const { s, cookie } = await member()
    for (let i = 0; i < 25; i++) expect((await s.request('/api/me/keys', { body: { label: `K${i}`, app: 'any' }, cookie })).status).toBe(201)
    const over = await s.request('/api/me/keys', { body: { label: 'One more', app: 'any' }, cookie })
    expect(over.status).toBe(409)
  })

  it("can't change its password or sign in with one", async () => {
    const { s, cookie } = await member()
    expect((await s.request('/api/auth/password', { body: { current: 'x', next: 'whatever123' }, cookie })).status).toBe(403)
    expect((await s.request('/api/auth/login', { body: { name: 'Ivy', password: 'anything' } })).status).toBe(401)
  })
})
