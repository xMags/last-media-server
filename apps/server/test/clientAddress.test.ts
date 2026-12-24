import { describe, expect, it } from 'vitest'
import { proxyPlace, setSettings } from '../src/config/settings.js'
import { clientAddress, isPrivateAddress } from '../src/http/clientAddress.js'
import { makeServer } from './helpers.js'

describe('client address behind a proxy', () => {
  it('ignores the header unless the owner says there is a proxy', () => {
    expect(clientAddress('192.168.1.2', '203.0.113.9', 'none')).toBe('192.168.1.2')
  })

  it("uses the nearest proxy's report when the connection comes from the home network", () => {
    expect(clientAddress('172.18.0.1', '203.0.113.9', 'home-network')).toBe('203.0.113.9')
    expect(clientAddress('::ffff:127.0.0.1', '203.0.113.9', 'home-network')).toBe('203.0.113.9')
    expect(clientAddress('::1', '2001:db8::5', 'home-network')).toBe('2001:db8::5')
    expect(clientAddress('100.101.1.2', '203.0.113.9:4455', 'home-network')).toBe('203.0.113.9')
  })

  it('takes only the rightmost entry, which the client cannot choose', () => {
    expect(clientAddress('10.0.0.2', '1.1.1.1, 2.2.2.2, 203.0.113.9', 'home-network')).toBe('203.0.113.9')
  })

  it("never trusts the header on a connection from the internet, or a value that isn't an address", () => {
    expect(clientAddress('198.51.100.7', '203.0.113.9', 'home-network')).toBe('198.51.100.7')
    expect(clientAddress('10.0.0.2', 'not-an-ip', 'home-network')).toBe('10.0.0.2')
    expect(clientAddress('10.0.0.2', '', 'home-network')).toBe('10.0.0.2')
  })

  it('believes the built-in tunnel only, which runs beside the server', () => {
    expect(clientAddress('127.0.0.1', '203.0.113.9', 'this-machine')).toBe('203.0.113.9')
    expect(clientAddress('::ffff:127.0.0.1', '203.0.113.9', 'this-machine')).toBe('203.0.113.9')
    expect(clientAddress('::1', '203.0.113.9', 'this-machine')).toBe('203.0.113.9')
    expect(clientAddress('192.168.1.20', '203.0.113.9', 'this-machine')).toBe('192.168.1.20')
    expect(clientAddress('172.18.0.1', '203.0.113.9', 'this-machine')).toBe('172.18.0.1')
  })

  it('is told where the proxy sits by how the server is reached', () => {
    const { db } = makeServer().deps
    expect(proxyPlace(db)).toBe('none')
    setSettings(db, { outsideMode: 'tunnel' })
    expect(proxyPlace(db)).toBe('this-machine')
    setSettings(db, { outsideMode: 'proxy' })
    expect(proxyPlace(db)).toBe('home-network')
    setSettings(db, { outsideMode: 'off', behindProxy: true })
    expect(proxyPlace(db)).toBe('home-network')
  })

  it('knows the private ranges', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1']) expect(isPrivateAddress(a), a).toBe(true)
    for (const a of ['172.32.0.1', '100.128.0.1', '8.8.8.8', '2001:db8::1', 'unknown']) expect(isPrivateAddress(a), a).toBe(false)
  })

  it('is an owner setting, off by default', async () => {
    const s = makeServer()
    const cookie = await s.claim()
    expect((await (await s.request('/api/settings', { cookie })).json()).behindProxy).toBe(false)
    const saved = await (await s.request('/api/settings', { method: 'PATCH', body: { behindProxy: true }, cookie })).json()
    expect(saved.behindProxy).toBe(true)
  })
})
