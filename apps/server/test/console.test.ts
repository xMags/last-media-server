import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { findWebDir } from '../src/http/static.js'
import { makeServer } from './helpers.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-web-'))
const web = path.join(root, 'dist')
fs.mkdirSync(path.join(web, 'assets'), { recursive: true })
fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>console</title>')
fs.writeFileSync(path.join(web, 'assets', 'app-abc123.js'), 'console.log(1)')
fs.writeFileSync(path.join(root, 'secret.txt'), 'outside')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('admin console', () => {
  const s = makeServer({ webDir: web })

  it('serves the page for console routes, fresh every time', async () => {
    for (const p of ['/', '/libraries', '/settings']) {
      const res = await s.request(p)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/html')
      expect(res.headers.get('cache-control')).toBe('no-cache')
    }
  })

  it('serves hashed assets with long caching, and 404s missing ones', async () => {
    const res = await s.request('/assets/app-abc123.js')
    expect(res.headers.get('content-type')).toContain('text/javascript')
    expect(res.headers.get('cache-control')).toContain('immutable')
    expect((await s.request('/assets/gone.js')).status).toBe(404)
  })

  it('never serves files outside its folder', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
      expect(await (await s.request(p)).text()).not.toContain('outside')
    }
  })

  it('keeps API, media and add-on misses as JSON 404s', async () => {
    for (const p of ['/api/nope', '/media/nope', '/addon/x/y']) {
      const res = await s.request(p)
      expect(res.status).toBe(404)
      expect(res.headers.get('content-type')).toContain('application/json')
    }
  })

  it('finds the first folder that holds a build', () => {
    expect(findWebDir([undefined, path.join(root, 'missing'), web])).toBe(path.resolve(web))
    expect(findWebDir([path.join(root, 'missing')])).toBeNull()
  })
})
