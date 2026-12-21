import * as client from 'openid-client'
import { describe, expect, it } from 'vitest'
import { HALO_REDIRECT_URI } from '../src/oidc/service.js'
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
  expect(config).toEqual({ mode: 'oidc', issuer: `${origin}/oidc`, clientId: 'halo', scopes: ['openid', 'profile', 'offline_access'] })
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
async function followToHalo(origin: string, b: Browser, res: Response): Promise<URL> {
  let current = res
  for (let i = 0; i < 6; i++) {
    const location = current.headers.get('location')
    expect(current.status, await current.clone().text()).toBeGreaterThanOrEqual(300)
    if (location?.startsWith(HALO_REDIRECT_URI)) return new URL(location)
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
