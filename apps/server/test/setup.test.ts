import { describe, expect, it } from 'vitest'
import { SetupCode } from '../src/auth/setupCode.js'
import { SETUP_CODE, makeServer } from './helpers.js'

describe('first-run claim', () => {
  it('reports an unclaimed server, then a claimed one', async () => {
    const s = makeServer()
    expect(await (await s.request('/api/setup')).json()).toEqual({ claimed: false })
    await s.claim()
    expect(await (await s.request('/api/setup')).json()).toEqual({ claimed: true })
  })

  it('rejects a wrong code and accepts the right one in any case and spacing', async () => {
    const s = makeServer()
    const wrong = await s.request('/api/setup/claim', { body: { code: 'ZZZZ-ZZZZ', name: 'Dev', password: 'correct horse' } })
    expect(wrong.status).toBe(403)
    expect((await wrong.json()).code).toBe('wrong_code')

    const ok = await s.request('/api/setup/claim', { body: { code: ' abcd-2345 ', name: 'Dev', password: 'correct horse' } })
    expect(ok.status).toBe(201)
    expect(ok.headers.get('set-cookie')).toMatch(/lms_session=.+HttpOnly.+SameSite=Strict/i)
  })

  it('allows only one owner, and the code stops working after use', async () => {
    const s = makeServer()
    await s.claim()
    const again = await s.request('/api/setup/claim', { body: { code: SETUP_CODE, name: 'Other', password: 'correct horse' } })
    expect(again.status).toBe(409)
    expect(s.deps.setupCode.active).toBe(false)
  })

  it('rejects two claims racing each other', async () => {
    const s = makeServer()
    const body = { code: SETUP_CODE, name: 'Dev', password: 'correct horse' }
    const results = await Promise.all([s.request('/api/setup/claim', { body }), s.request('/api/setup/claim', { body: { ...body, name: 'Rival' } })])
    expect(results.map((r) => r.status).sort()).toEqual([201, 409])
  })

  it('slows down code guessing', async () => {
    const s = makeServer()
    const body = { code: 'WRONG000', name: 'Dev', password: 'correct horse' }
    for (let i = 0; i < 10; i++) expect((await s.request('/api/setup/claim', { body })).status).toBe(403)
    const blocked = await s.request('/api/setup/claim', { body: { ...body, code: SETUP_CODE } })
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('validates the password length', async () => {
    const s = makeServer()
    const res = await s.request('/api/setup/claim', { body: { code: SETUP_CODE, name: 'Dev', password: 'short' } })
    expect(res.status).toBe(400)
  })
})

describe('SetupCode', () => {
  it('formats as XXXX-XXXX from an unambiguous alphabet', () => {
    const code = new SetupCode()
    expect(code.display).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
  })
})
