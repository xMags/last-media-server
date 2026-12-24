import * as client from 'openid-client'
import { describe, expect, it } from 'vitest'
import { oidcPayloads } from '../src/db/schema.js'
import { OidcStore } from '../src/oidc/adapter.js'
import { HALO_APP_REDIRECT_URI, HALO_APP_SIGNED_OUT_URI, HALO_REDIRECT_URI, LMP_CLIENT_ID } from '../src/oidc/service.js'
import { makeServer, sessionCookie } from './helpers.js'

/** A browser: keeps cookies per server and follows nothing by itself. */
function browser() {
  const jar = new Map<string, string>()
  const go = async (url: string, init: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...init.headers }
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (init.form) headers['content-type'] = 'application/x-www-form-urlencoded'
    const res = await fetch(url, { method: init.method ?? (init.form ? 'POST' : 'GET'), headers, redirect: 'manual', body: init.form ? new URLSearchParams(init.form).toString() : undefined })
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const at = pair?.indexOf('=') ?? -1
      if (!pair || at < 0) continue
      const name = pair.slice(0, at)
      const value = pair.slice(at + 1)
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(line)) jar.delete(name)
      else jar.set(name, value)
    }
    return res
  }
  return { go }
}

type Browser = ReturnType<typeof browser>

async function setup() {
  const s = makeServer()
  const owner = await s.claim('Dev', 'correct horse')
  const origin = await s.listen()
  const config = (await (await fetch(`${origin}/halo/auth/config`)).json()) as { issuer: string; scopes: string[] }
  expect(config).toEqual({ mode: 'oidc', issuer: `${origin}/oidc`, clientId: 'halo', scopes: ['openid', 'profile', 'offline_access'], deviceSignIn: true })
  // What Halo does: discovery from the issuer, then a public client with PKCE.
  const halo = await client.discovery(new URL(config.issuer), 'halo', undefined, client.None(), { execute: [client.allowInsecureRequests] })
  return { s, owner, origin, halo, scopes: config.scopes.join(' ') as string }
}

/** Starts a Halo sign-in in the browser; returns where the server sent it, and what Halo needs to finish. */
async function start(ctx: Awaited<ReturnType<typeof setup>>, b: Browser, extra: Record<string, string> = {}) {
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const url = client.buildAuthorizationUrl(ctx.halo, {
    redirect_uri: HALO_REDIRECT_URI,
    scope: ctx.scopes,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    ...extra,
  })
  const res = await b.go(url.href)
  return { res, verifier, state }
}

const absolute = (origin: string, location: string | null) => new URL(location ?? '', origin).href

/** Follows the server's redirects until it sends the browser back to Halo; returns that address. */
async function followToHalo(origin: string, b: Browser, res: Response, to = HALO_REDIRECT_URI): Promise<URL> {
  let current = res
  for (let i = 0; i < 6; i++) {
    const location = current.headers.get('location')
    expect(current.status, await current.clone().text()).toBeGreaterThanOrEqual(300)
    if (location?.startsWith(to)) return new URL(location)
    current = await b.go(absolute(origin, location))
  }
  throw new Error('never reached Halo')
}

/** A whole sign-in with a name and password; returns Halo's tokens. */
async function signIn(ctx: Awaited<ReturnType<typeof setup>>, name: string, password: string, b = browser()) {
  const { res, verifier, state } = await start(ctx, b)
  const page = absolute(ctx.origin, res.headers.get('location'))
  expect(new URL(page).pathname).toMatch(/^\/oidc\/interaction\/[\w-]+$/)
  const form = await b.go(page)
  expect(form.status).toBe(200)
  const posted = await b.go(`${page}/login`, { form: { name, password } })
  const back = await followToHalo(ctx.origin, b, posted)
  const tokens = await client.authorizationCodeGrant(ctx.halo, back, { pkceCodeVerifier: verifier, expectedState: state })
  return { tokens, browser: b }
}

const me = (origin: string, token: string) => fetch(`${origin}/halo/auth/me`, { headers: { authorization: `Bearer ${token}` } })

describe('signing in to Halo with this server', () => {
  it('signs the owner in with their console name and password, and keeps them signed in', async () => {
    const ctx = await setup()
    const { tokens, browser: b } = await signIn(ctx, 'dev', 'correct horse')
    expect(tokens.refresh_token).toBeTruthy()
    expect(tokens.claims()).toMatchObject({ iss: `${ctx.origin}/oidc`, aud: 'halo' })
    const who = await me(ctx.origin, tokens.access_token)
    expect(who.status).toBe(200)
    expect(await who.json()).toMatchObject({ username: 'Dev', isAdmin: false })

    // Renewing replaces the refresh token; the new access token works.
    const renewed = await client.refreshTokenGrant(ctx.halo, tokens.refresh_token!)
    expect(renewed.refresh_token).toBeTruthy()
    expect(renewed.refresh_token).not.toBe(tokens.refresh_token)
    expect((await me(ctx.origin, renewed.access_token)).status).toBe(200)

    // The same browser signs in again without the password, but only after the person confirms.
    const again = await start(ctx, b)
    const confirm = absolute(ctx.origin, again.res.headers.get('location'))
    const shown = await b.go(confirm)
    expect(shown.status).toBe(200)
    expect(await shown.text()).toContain('Continue as Dev?')
    const back = await followToHalo(ctx.origin, b, await b.go(`${confirm}/confirm`, { form: {} }))
    const second = await client.authorizationCodeGrant(ctx.halo, back, { pkceCodeVerifier: again.verifier, expectedState: again.state })
    expect((await me(ctx.origin, second.access_token)).status).toBe(200)

    // Signing out of Halo revokes its refresh token.
    await client.tokenRevocation(ctx.halo, renewed.refresh_token!)
    await expect(client.refreshTokenGrant(ctx.halo, renewed.refresh_token!)).rejects.toThrow()
  })

  it("signs the browser out when Halo signs out, so the next sign-in asks for the password", async () => {
    const ctx = await setup()
    const { tokens, browser: b } = await signIn(ctx, 'Dev', 'correct horse')
    // What Halo opens on sign-out: the end-session page, with the ID token as a hint.
    const ask = await b.go(`${ctx.origin}/oidc/session/end?id_token_hint=${tokens.id_token}`)
    expect(ask.status).toBe(200)
    expect(ask.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await ask.text()
    expect(html).toContain('Sign out?')
    const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? ''
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)?.[1] ?? ''
    let res = await b.go(absolute(ctx.origin, action.replace(/&amp;/g, '&')), { form: { xsrf, logout: 'yes' } })
    for (let i = 0; i < 4 && res.status >= 300 && res.status < 400; i++) res = await b.go(absolute(ctx.origin, res.headers.get('location')))
    expect(await res.text()).toContain("You&#39;re signed out")
    const next = await start(ctx, b)
    expect(await (await b.go(absolute(ctx.origin, next.res.headers.get('location')))).text()).toContain('name="password"')
  })

  it('refuses a wrong password, and slows down guessing', async () => {
    const ctx = await setup()
    const b = browser()
    const { res } = await start(ctx, b)
    const page = absolute(ctx.origin, res.headers.get('location'))
    await b.go(page)
    const wrong = await b.go(`${page}/login`, { form: { name: 'Dev', password: 'wrong horse' } })
    expect(wrong.status).toBe(401)
    expect(await wrong.text()).toContain("That name and password don&#39;t match.")
    for (let i = 0; i < 9; i++) await b.go(`${page}/login`, { form: { name: 'Dev', password: 'wrong horse' } })
    const limited = await b.go(`${page}/login`, { form: { name: 'Dev', password: 'correct horse' } })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
  })

  it('shows a locked-down page and refuses forms from other sites', async () => {
    const ctx = await setup()
    const b = browser()
    const { res } = await start(ctx, b)
    const page = absolute(ctx.origin, res.headers.get('location'))
    const form = await b.go(page)
    expect(form.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(form.headers.get('cache-control')).toBe('no-store')
    // Browsers send `Origin: null` on a no-referrer page's own form, which the origin check would refuse.
    expect(form.headers.get('referrer-policy')).toBe('same-origin')
    const own = await b.go(`${page}/login`, { form: { name: 'Dev', password: 'wrong horse' }, headers: { origin: ctx.origin } })
    expect(own.status).toBe(401)
    expect((await b.go(`${page}/login`, { form: { name: 'Dev', password: 'wrong horse' }, headers: { origin: 'null' } })).status).toBe(403)
    const forged = await b.go(`${page}/login`, { form: { name: 'Dev', password: 'correct horse' }, headers: { origin: 'https://evil.test' } })
    expect(forged.status).toBe(403)
    // Without the browser's interaction cookie the page is refused.
    expect((await browser().go(page)).status).toBe(400)
  })

  it('requires PKCE and the registered return address', async () => {
    const ctx = await setup()
    const noPkce = await browser().go(`${ctx.origin}/oidc/auth?client_id=halo&response_type=code&scope=openid&redirect_uri=${encodeURIComponent(HALO_REDIRECT_URI)}`)
    expect(noPkce.headers.get('location') ?? '').toContain('error=invalid_request')
    // Any port on the device's own address is allowed for an app there (RFC 8252); anywhere else is not.
    const elsewhere = await start(ctx, browser(), { redirect_uri: 'https://evil.test/callback' })
    expect(elsewhere.res.status).toBe(400)
    const strange = await browser().go(`${ctx.origin}/oidc/auth?client_id=someone-else&response_type=code&scope=openid`)
    expect(strange.status).toBe(400)
  })

  it('keeps no token a copy of the database could be used to sign in with', async () => {
    const ctx = await setup()
    const { tokens } = await signIn(ctx, 'Dev', 'correct horse')
    const stored = JSON.stringify(ctx.s.deps.db.select().from(oidcPayloads).all())
    expect(stored).toContain('RefreshToken')
    expect(stored).not.toContain(tokens.access_token)
    expect(stored).not.toContain(tokens.refresh_token)
  })

  it('keeps people signed in when rows stored readable by an older version are found', async () => {
    const { db, secret } = makeServer().deps
    const payload = { jti: 'raw-token', kind: 'RefreshToken', accountId: 'acct', grantId: 'g1' }
    db.insert(oidcPayloads).values({ kind: 'RefreshToken', id: 'raw-token', payload: JSON.stringify(payload), accountId: 'acct', grantId: 'g1' }).run()

    const tokens = new OidcStore(db, secret).adapter('RefreshToken')
    expect(await tokens.find('raw-token')).toEqual(payload)
    expect(JSON.stringify(db.select().from(oidcPayloads).all())).not.toContain('raw-token')
    // A later start leaves them as they are.
    expect(await new OidcStore(db, secret).adapter('RefreshToken').find('raw-token')).toEqual(payload)
  })

  it('ends Halo sign-ins when the password changes', async () => {
    const ctx = await setup()
    const { tokens } = await signIn(ctx, 'Dev', 'correct horse')
    const changed = await ctx.s.request('/api/auth/password', { cookie: ctx.owner, body: { current: 'correct horse', next: 'battery staple' } })
    expect(changed.status).toBe(204)
    expect((await me(ctx.origin, tokens.access_token)).status).toBe(401)
    await expect(client.refreshTokenGrant(ctx.halo, tokens.refresh_token!)).rejects.toThrow()
    const fresh = await signIn(ctx, 'Dev', 'battery staple')
    expect((await me(ctx.origin, fresh.tokens.access_token)).status).toBe(200)
  })

  /** Gives the right password, but stops before following the server on. */
  async function halfSignIn(ctx: Awaited<ReturnType<typeof setup>>, name: string, password: string) {
    const b = browser()
    const page = absolute(ctx.origin, (await start(ctx, b)).res.headers.get('location'))
    const posted = await b.go(`${page}/login`, { form: { name, password } })
    expect(posted.status).toBe(303)
    return () => b.go(absolute(ctx.origin, posted.headers.get('location')))
  }

  it('ends a half-finished sign-in when the password changes', async () => {
    const ctx = await setup()
    const goOn = await halfSignIn(ctx, 'Dev', 'correct horse')
    await ctx.s.request('/api/auth/password', { cookie: ctx.owner, body: { current: 'correct horse', next: 'battery staple' } })
    expect((await goOn()).status).toBe(400)
  })

  it('ends a half-finished sign-in when an invite resets the password', async () => {
    const ctx = await setup()
    const { s, owner } = ctx
    const maya = await (await s.request('/api/users', { body: { name: 'Maya' }, cookie: owner })).json()
    const setPassword = async (password: string) => {
      const { token } = await (await s.request(`/api/users/${maya.id}/invite`, { method: 'POST', body: {}, cookie: owner })).json()
      expect((await s.request(`/api/invite/${token}`, { body: { password } })).status).toBe(200)
    }
    await setPassword('old password')
    const goOn = await halfSignIn(ctx, 'Maya', 'old password')
    await setPassword('new password')
    expect((await goOn()).status).toBe(400)
  })
})

describe('member invites', () => {
  async function invite(s: ReturnType<typeof makeServer>, owner: string, userId: string): Promise<string> {
    const res = await s.request(`/api/users/${userId}/invite`, { method: 'POST', body: {}, cookie: owner })
    expect(res.status).toBe(201)
    return (await res.json()).token
  }

  it('lets a member set a password once, then sign in to the console and Halo with it', async () => {
    const ctx = await setup()
    const { s, owner } = ctx
    const maya = await (await s.request('/api/users', { body: { name: 'Maya' }, cookie: owner })).json()
    expect(maya.passwordSet).toBe(false)
    const token = await invite(s, owner, maya.id)

    expect(await (await s.request(`/api/invite/${token}`)).json()).toMatchObject({ name: 'Maya', hasPassword: false })
    expect((await s.request(`/api/invite/${token}`, { body: { password: 'short' } })).status).toBe(400)
    const set = await s.request(`/api/invite/${token}`, { body: { password: 'maya password' } })
    expect(set.status).toBe(200)
    expect(await (await s.request('/api/auth/me', { cookie: sessionCookie(set) })).json()).toEqual({ name: 'Maya', role: 'member' })

    // Spent.
    expect((await s.request(`/api/invite/${token}`)).status).toBe(404)
    expect((await s.request(`/api/invite/${token}`, { body: { password: 'another password' } })).status).toBe(404)
    const users = await (await s.request('/api/users', { cookie: owner })).json()
    expect(users.find((u: { name: string }) => u.name === 'Maya')).toMatchObject({ passwordSet: true, inviteExpiresAt: null })

    expect((await s.request('/api/auth/login', { body: { name: 'maya', password: 'maya password' } })).status).toBe(200)
    const { tokens } = await signIn(ctx, 'Maya', 'maya password')
    expect(await (await me(ctx.origin, tokens.access_token)).json()).toMatchObject({ id: maya.id, username: 'Maya' })

    // A new invite resets the password and ends what was signed in with the old one.
    const reset = await invite(s, owner, maya.id)
    expect(await (await s.request(`/api/invite/${reset}`)).json()).toMatchObject({ hasPassword: true })
    expect((await s.request(`/api/invite/${reset}`, { body: { password: 'new maya password' } })).status).toBe(200)
    expect((await me(ctx.origin, tokens.access_token)).status).toBe(401)
    expect((await s.request('/api/auth/login', { body: { name: 'Maya', password: 'maya password' } })).status).toBe(401)
  })

  it("doesn't let a member without a password sign in, and refuses bad or owner invites", async () => {
    const ctx = await setup()
    const { s, owner } = ctx
    const ivy = await (await s.request('/api/users', { body: { name: 'Ivy' }, cookie: owner })).json()
    expect((await s.request('/api/auth/login', { body: { name: 'Ivy', password: 'anything at all' } })).status).toBe(401)
    expect((await s.request('/api/invite/not-a-token')).status).toBe(404)
    expect((await s.request(`/api/invite/${'A'.repeat(43)}`, { body: { password: 'long enough' } })).status).toBe(404)
    const me = await (await s.request('/api/users', { cookie: owner })).json()
    const ownerId = me.find((u: { role: string }) => u.role === 'owner').id
    expect((await s.request(`/api/users/${ownerId}/invite`, { method: 'POST', body: {}, cookie: owner })).status).toBe(400)
    expect(ivy.passwordSet).toBe(false)
  })

  it('lets a member change their own password', async () => {
    const ctx = await setup()
    const { s, owner } = ctx
    const maya = await (await s.request('/api/users', { body: { name: 'Maya' }, cookie: owner })).json()
    const set = await s.request(`/api/invite/${await invite(s, owner, maya.id)}`, { body: { password: 'maya password' } })
    const cookie = sessionCookie(set)
    expect((await s.request('/api/auth/password', { cookie, body: { current: 'maya password', next: 'better password' } })).status).toBe(204)
    expect((await s.request('/api/auth/login', { body: { name: 'Maya', password: 'better password' } })).status).toBe(200)
  })
})

/** Follows redirects in the browser until a page answers; returns it. */
async function settle(origin: string, b: Browser, res: Response): Promise<Response> {
  let current = res
  for (let i = 0; i < 8 && current.status >= 300 && current.status < 400; i++) current = await b.go(absolute(origin, current.headers.get('location')))
  return current
}

const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? ''

/** What a TV asks the token endpoint while it waits. */
async function poll(ctx: Awaited<ReturnType<typeof setup>>, deviceCode: string) {
  const res = await fetch(`${ctx.origin}/oidc/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: 'halo' }).toString(),
  })
  return { status: res.status, body: (await res.json()) as Record<string, string> }
}

/** Opens the QR code's address on a phone and gets as far as the "is this your TV's code" page. */
async function openCode(ctx: Awaited<ReturnType<typeof setup>>, b: Browser, complete: string) {
  // The address with the code in it answers with a form that sends the code on by itself.
  const auto = await b.go(complete)
  expect(auto.status).toBe(200)
  const html = await auto.text()
  const confirm = await b.go(`${ctx.origin}/oidc/device`, { form: { xsrf: field(html, 'xsrf'), user_code: field(html, 'user_code') } })
  expect(confirm.status).toBe(200)
  expect(confirm.headers.get('content-security-policy')).toContain("default-src 'none'")
  return confirm.text()
}

describe('signing in on phones and TVs', () => {
  it("takes the phone app's own return address, and its sign-out return", async () => {
    const ctx = await setup()
    const b = browser()
    const { res, verifier, state } = await start(ctx, b, { redirect_uri: HALO_APP_REDIRECT_URI })
    const page = absolute(ctx.origin, res.headers.get('location'))
    await b.go(page)
    const back = await followToHalo(ctx.origin, b, await b.go(`${page}/login`, { form: { name: 'Dev', password: 'correct horse' } }), HALO_APP_REDIRECT_URI)
    const tokens = await client.authorizationCodeGrant(ctx.halo, back, { pkceCodeVerifier: verifier, expectedState: state })
    expect(tokens.refresh_token).toBeTruthy()
    expect((await me(ctx.origin, tokens.access_token)).status).toBe(200)

    const ask = await b.go(`${ctx.origin}/oidc/session/end?id_token_hint=${tokens.id_token}&post_logout_redirect_uri=${encodeURIComponent(HALO_APP_SIGNED_OUT_URI)}`)
    expect(ask.status).toBe(200)
    const html = await ask.text()
    const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? ''
    const done = await b.go(absolute(ctx.origin, action.replace(/&amp;/g, '&')), { form: { xsrf: field(html, 'xsrf'), logout: 'yes' } })
    let location = done.headers.get('location') ?? ''
    for (let i = 0; i < 4 && !location.startsWith('halo:'); i++) location = (await b.go(absolute(ctx.origin, location))).headers.get('location') ?? ''
    expect(location.startsWith(HALO_APP_SIGNED_OUT_URI)).toBe(true)
  })

  it('signs a TV in with a code approved on a phone', async () => {
    const ctx = await setup()
    const started = await client.initiateDeviceAuthorization(ctx.halo, { scope: ctx.scopes })
    expect(started.user_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/)
    expect(started.verification_uri).toBe(`${ctx.origin}/oidc/device`)
    expect((await poll(ctx, started.device_code)).body.error).toBe('authorization_pending')

    const b = browser()
    const confirm = await openCode(ctx, b, started.verification_uri_complete!)
    expect(confirm).toContain('Sign in Halo on your TV?')
    expect(confirm).toContain(started.user_code)
    const login = await settle(ctx.origin, b, await b.go(`${ctx.origin}/oidc/device`, { form: { xsrf: field(confirm, 'xsrf'), user_code: field(confirm, 'user_code'), confirm: 'yes' } }))
    const form = await login.text()
    const action = /action="([^"]+\/login)"/.exec(form)?.[1] ?? ''
    expect(action).toMatch(/^\/oidc\/interaction\/[\w-]+\/login$/)
    const done = await settle(ctx.origin, b, await b.go(absolute(ctx.origin, action), { form: { name: 'Dev', password: 'correct horse' } }))
    expect(done.status).toBe(200)
    expect(await done.text()).toContain('Go back to your TV')

    const approved = await poll(ctx, started.device_code)
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.refresh_token).toBeTruthy()
    expect((await me(ctx.origin, approved.body.access_token!)).status).toBe(200)
    // The TV keeps itself signed in like any other device.
    const renewed = await client.refreshTokenGrant(ctx.halo, approved.body.refresh_token!)
    expect((await me(ctx.origin, renewed.access_token)).status).toBe(200)
    // A code is good for one sign-in only.
    expect((await poll(ctx, started.device_code)).body.error).toBe('invalid_grant')
  })

  it('tells the TV when the phone cancels, and refuses a wrong code', async () => {
    const ctx = await setup()
    const started = await client.initiateDeviceAuthorization(ctx.halo, { scope: ctx.scopes })
    const b = browser()
    const confirm = await openCode(ctx, b, started.verification_uri_complete!)
    const cancelled = await b.go(`${ctx.origin}/oidc/device`, { form: { xsrf: field(confirm, 'xsrf'), user_code: field(confirm, 'user_code'), confirm: 'yes', abort: 'yes' } })
    expect(await cancelled.text()).toContain('Signing in the TV was cancelled.')
    expect((await poll(ctx, started.device_code)).body.error).toBe('access_denied')

    const typed = await b.go(`${ctx.origin}/oidc/device`)
    const page = await typed.text()
    expect(page).toContain('Enter the code shown on your TV.')
    const wrong = await b.go(`${ctx.origin}/oidc/device`, { form: { xsrf: field(page, 'xsrf'), user_code: 'BCDF-GHJK' } })
    expect(wrong.status).toBe(400)
    expect(await wrong.text()).toContain('That code isn&#39;t right.')
  })

  it('limits how many TV codes one network can ask for', async () => {
    const ctx = await setup()
    for (let i = 0; i < 20; i++) await client.initiateDeviceAuthorization(ctx.halo, { scope: ctx.scopes })
    const res = await fetch(`${ctx.origin}/oidc/device/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'halo', scope: ctx.scopes }).toString(),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBeTruthy()

    // The sign-in library takes other spellings of the address; so does the limit.
    for (const path of ['/oidc/device/auth/', '/oidc/DEVICE/auth']) {
      const again = await fetch(ctx.origin + path, { method: 'POST', body: new URLSearchParams({ client_id: 'halo', scope: ctx.scopes }) })
      expect(again.status).toBe(429)
    }
  })

  it('limits how many sign-ins one network can start, and how much each can store', async () => {
    const ctx = await setup()
    const rows = () => ctx.s.deps.db.select().from(oidcPayloads).all().length
    expect((await start(ctx, browser(), { state: 'x'.repeat(5000) })).res.status).toBe(414)
    const asPicture = { headers: { 'sec-fetch-dest': 'image' }, redirect: 'manual' } as const
    for (let i = 0; i < 5; i++) expect((await fetch(`${ctx.origin}/oidc/auth?client_id=halo`, asPicture)).status).toBe(403)
    expect(rows()).toBe(0)

    for (let i = 0; i < 60; i++) expect((await start(ctx, browser())).res.status).toBe(303)
    const stored = rows()
    const { res } = await start(ctx, browser())
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBeTruthy()
    expect(await res.text()).toContain('Too many sign-ins')
    expect((await fetch(`${ctx.origin}/oidc/AUTH/?client_id=halo`, { redirect: 'manual' })).status).toBe(429)
    expect(rows()).toBe(stored)
  })
})

describe('signing in to Last Music Player with this server', () => {
  /** The Player's return address: the port is one the system picked. */
  const PLAYER_RETURN = 'http://127.0.0.1:53817/callback'

  async function playerSetup() {
    const ctx = await setup()
    const player = await client.discovery(new URL(`${ctx.origin}/oidc`), LMP_CLIENT_ID, undefined, client.None(), { execute: [client.allowInsecureRequests] })
    return { ...ctx, player }
  }

  /** What the Player does: a browser sign-in with PKCE, then the code for a sign-in token. */
  async function playerSignIn(ctx: Awaited<ReturnType<typeof playerSetup>>, name = 'Dev', password = 'correct horse', scope = 'openid') {
    const b = browser()
    const verifier = client.randomPKCECodeVerifier()
    const state = client.randomState()
    const url = client.buildAuthorizationUrl(ctx.player, {
      redirect_uri: PLAYER_RETURN,
      scope,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
    })
    const page = absolute(ctx.origin, (await b.go(url.href)).headers.get('location'))
    const form = await b.go(page)
    expect(await form.text()).toContain('Last Music Player')
    const back = await followToHalo(ctx.origin, b, await b.go(`${page}/login`, { form: { name, password } }), PLAYER_RETURN)
    return client.authorizationCodeGrant(ctx.player, back, { pkceCodeVerifier: verifier, expectedState: state })
  }

  const takeKey = (origin: string, token: string) => fetch(`${origin}/v1/sign-in/key`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  const search = (origin: string, key: string) => fetch(`${origin}/v1/search?q=x`, { headers: { authorization: `Bearer ${key}` } })
  const keysOf = async (ctx: Awaited<ReturnType<typeof playerSetup>>) =>
    (await (await ctx.s.request('/api/keys', { cookie: ctx.owner })).json()) as Array<{ label: string; app: string }>

  it('trades one sign-in for a key of its own, once', async () => {
    const ctx = await playerSetup()
    // It may ask for more, but it gets no refresh token: the sign-in token is spent at once.
    const tokens = await playerSignIn(ctx, 'dev', 'correct horse', 'openid offline_access')
    expect(tokens.refresh_token).toBeUndefined()

    const res = await takeKey(ctx.origin, tokens.access_token)
    expect(res.status).toBe(201)
    const { key, name, access_token, token_type } = (await res.json()) as { key: string; name: string; access_token: string; token_type: string }
    expect(key).toMatch(/^lms_[0-9A-Za-z]{32}$/)
    expect(name).toBe('Dev')
    // The account API's names for the same key.
    expect(access_token).toBe(key)
    expect(token_type).toBe('Bearer')
    expect((await search(ctx.origin, key)).status).toBe(200)
    expect(await keysOf(ctx)).toEqual([expect.objectContaining({ label: 'Last Music Player sign-in', app: 'lmp' })])

    // Spent: the same token gets nothing more, and it never worked as Halo's.
    expect((await takeKey(ctx.origin, tokens.access_token)).status).toBe(401)
    expect((await me(ctx.origin, tokens.access_token)).status).toBe(401)
    // Halo's sign-in can't be traded for a Player key.
    const halo = await signIn(ctx, 'Dev', 'correct horse')
    expect((await takeKey(ctx.origin, halo.tokens.access_token)).status).toBe(401)
    expect((await takeKey(ctx.origin, 'not a token')).status).toBe(401)
  })

  it('makes one key when the same token is sent twice at once', async () => {
    const ctx = await playerSetup()
    const tokens = await playerSignIn(ctx)
    const answers = await Promise.all([takeKey(ctx.origin, tokens.access_token), takeKey(ctx.origin, tokens.access_token)])
    expect(answers.map((r) => r.status).sort()).toEqual([201, 401])
    expect(await keysOf(ctx)).toHaveLength(1)
  })

  it('deletes its own key on sign-out, but never a key made in the console', async () => {
    const ctx = await playerSetup()
    const first = (await (await takeKey(ctx.origin, (await playerSignIn(ctx)).access_token)).json()) as { key: string }
    const second = (await (await takeKey(ctx.origin, (await playerSignIn(ctx)).access_token)).json()) as { key: string }
    const signOut = (key: string) => fetch(`${ctx.origin}/v1/sign-in/key`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } })

    expect((await signOut(first.key)).status).toBe(204)
    expect((await search(ctx.origin, first.key)).status).toBe(401)
    // The other PC stays signed in.
    expect((await search(ctx.origin, second.key)).status).toBe(200)
    expect((await signOut(first.key)).status).toBe(401)

    const [owner] = (await (await ctx.s.request('/api/users', { cookie: ctx.owner })).json()) as Array<{ id: string }>
    const made = (await (await ctx.s.request('/api/keys', { body: { userId: owner!.id, label: 'Kitchen PC', app: 'lmp' }, cookie: ctx.owner })).json()) as { key: string }
    expect((await signOut(made.key)).status).toBe(403)
    expect((await search(ctx.origin, made.key)).status).toBe(200)
  })

  it('ends Player sign-ins when the password changes, and keeps keys made in the console', async () => {
    const ctx = await playerSetup()
    const signedIn = (await (await takeKey(ctx.origin, (await playerSignIn(ctx)).access_token)).json()) as { key: string }
    // A sign-in finished in the browser but not yet traded for a key.
    const pending = await playerSignIn(ctx)
    const [owner] = (await (await ctx.s.request('/api/users', { cookie: ctx.owner })).json()) as Array<{ id: string }>
    const made = (await (await ctx.s.request('/api/keys', { body: { userId: owner!.id, label: 'Kitchen PC', app: 'lmp' }, cookie: ctx.owner })).json()) as { key: string }

    const changed = await ctx.s.request('/api/auth/password', { cookie: ctx.owner, body: { current: 'correct horse', next: 'battery staple' } })
    expect(changed.status).toBe(204)
    expect((await search(ctx.origin, signedIn.key)).status).toBe(401)
    expect((await takeKey(ctx.origin, pending.access_token)).status).toBe(401)
    expect((await search(ctx.origin, made.key)).status).toBe(200)
  })
})
