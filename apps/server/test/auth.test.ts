import { describe, expect, it } from 'vitest'
import { SESSION_TTL_MS } from '../src/auth/sessions.js'
import { makeServer, sessionCookie } from './helpers.js'

describe('owner sign-in', () => {
  it('signs in with the right password, case-insensitive name', async () => {
    const s = makeServer()
    await s.claim('Dev', 'correct horse')
    const res = await s.request('/api/auth/login', { body: { name: 'dev', password: 'correct horse' } })
    expect(res.status).toBe(200)
    const me = await s.request('/api/auth/me', { cookie: sessionCookie(res) })
    expect(await me.json()).toEqual({ name: 'Dev', role: 'owner' })
  })

  it('gives the same answer for a wrong password and an unknown name', async () => {
    const s = makeServer()
    await s.claim()
    const a = await s.request('/api/auth/login', { body: { name: 'Dev', password: 'nope nope' } })
    const b = await s.request('/api/auth/login', { body: { name: 'Nobody', password: 'nope nope' } })
    expect(a.status).toBe(401)
    expect(await a.json()).toEqual(await b.json())
  })

  it('locks out an address after repeated failures', async () => {
    const s = makeServer()
    await s.claim()
    for (let i = 0; i < 10; i++) await s.request('/api/auth/login', { body: { name: 'Dev', password: 'bad password' } })
    const res = await s.request('/api/auth/login', { body: { name: 'Dev', password: 'correct horse' } })
    expect(res.status).toBe(429)
  })

  it('signs out, and the old cookie stops working', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    expect((await s.request('/api/auth/logout', { method: 'POST', body: {}, cookie })).status).toBe(204)
    expect((await s.request('/api/auth/me', { cookie })).status).toBe(401)
  })

  it('expires sessions after their lifetime', async () => {
    let t = Date.now()
    const s = makeServer({ now: () => new Date(t) })
    const cookie = await s.claim()
    t += SESSION_TTL_MS + 1000
    expect((await s.request('/api/auth/me', { cookie })).status).toBe(401)
  })

  it('changing the password signs out other sessions only', async () => {
    const s = makeServer()
    const first = await s.claim('Dev', 'correct horse')
    const second = sessionCookie(await s.request('/api/auth/login', { body: { name: 'Dev', password: 'correct horse' } }))
    const res = await s.request('/api/auth/password', { body: { current: 'correct horse', next: 'battery staple' }, cookie: first })
    expect(res.status).toBe(204)
    expect((await s.request('/api/auth/me', { cookie: first })).status).toBe(200)
    expect((await s.request('/api/auth/me', { cookie: second })).status).toBe(401)
    expect((await s.request('/api/auth/login', { body: { name: 'Dev', password: 'battery staple' } })).status).toBe(200)
  })
})

describe('changing the password', () => {
  it('stops guesses at the current one, without locking other sessions', async () => {
    const s = makeServer()
    const stolen = await s.claim('Dev', 'correct horse')
    const own = sessionCookie(await s.request('/api/auth/login', { body: { name: 'Dev', password: 'correct horse' } }))
    const change = (cookie: string, current: string) => s.request('/api/auth/password', { body: { current, next: 'battery staple' }, cookie })

    for (let i = 0; i < 10; i++) expect((await change(stolen, 'a guess')).status).toBe(403)
    const stopped = await change(stolen, 'correct horse')
    expect(stopped.status).toBe(429)
    expect(Number(stopped.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await change(own, 'correct horse')).status).toBe(204)
  })
})

describe('cross-site protection', () => {
  it('rejects writes from another origin', async () => {
    const s = makeServer()
    const res = await s.request('/api/setup/claim', { body: { code: 'x', name: 'x', password: 'xxxxxxxx' }, headers: { origin: 'https://evil.example' } })
    expect(res.status).toBe(403)
  })

  it('rejects form-encoded writes', async () => {
    const s = makeServer()
    const res = await s.request('/api/auth/login', { body: 'name=Dev&password=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect(res.status).toBe(415)
  })

  it('accepts writes from the same host', async () => {
    const s = makeServer()
    await s.claim()
    const res = await s.request('/api/auth/login', { body: { name: 'Dev', password: 'correct horse' }, headers: { origin: 'http://lms.test' } })
    expect(res.status).toBe(200)
  })
})
