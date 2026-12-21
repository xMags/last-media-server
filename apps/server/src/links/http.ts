import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/**
 * Requests to linked services. Every call has a deadline and a size cap, so a
 * slow or hostile service can't stall a request. Home-network addresses are
 * allowed on purpose: only the owner adds services, and home servers are the
 * usual case. Redirects are followed a few hops, as public add-ons use them
 * (Cinemeta sends catalogues to another host), but a service on the internet
 * may never redirect this server into a private address.
 */

const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])

const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
]

const v4ToInt = (ip: string) => ip.split('.').reduce((acc, o) => (acc << 8) | Number(o), 0) >>> 0

/** Loopback, private, link-local, carrier-grade NAT (Tailscale) and unspecified addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const addr = v4ToInt(ip)
    return PRIVATE_V4.some(([net, bits]) => {
      const mask = (~0 << (32 - bits)) >>> 0
      return (addr & mask) === (v4ToInt(net) & mask)
    })
  }
  const groups = expandV6(ip)
  if (!groups) return false
  if (groups.every((g) => g === 0) || (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1)) return true
  if ((groups[0]! & 0xfe00) === 0xfc00 || (groups[0]! & 0xffc0) === 0xfe80) return true
  // An IPv4 address inside IPv6 (::ffff:a.b.c.d, which URLs rewrite to ::ffff:7f00:1, or the old ::a.b.c.d) is judged as IPv4.
  if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    return isPrivateAddress(`${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`)
  }
  return false
}

/** The eight 16-bit groups of an IPv6 address, with :: and a dotted IPv4 tail expanded; null if it isn't one. */
function expandV6(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null
  let text = ip.toLowerCase().replace(/%.*$/, '')
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::') as [string, string | undefined]
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const fill = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0')
  const all = [...left, ...fill, ...right]
  return all.length === 8 ? all.map((g) => parseInt(g, 16)) : null
}

export type Resolve = (host: string) => Promise<string[]>
const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

/** Whether every address the host has is private; an unresolvable host is not. */
async function isPrivateHost(host: string, resolve: Resolve): Promise<boolean> {
  const bare = host.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return isPrivateAddress(bare)
  try {
    const addrs = await resolve(bare)
    return addrs.length > 0 && addrs.some(isPrivateAddress)
  } catch {
    return false
  }
}

export class LinkError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface LinkRequest {
  method?: 'GET' | 'POST'
  body?: unknown
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  /** Looks up a host's addresses, to check redirect targets; the system resolver by default. */
  resolve?: Resolve
}

export type FetchLike = typeof fetch

export async function fetchJson(url: string, req: LinkRequest = {}, doFetch: FetchLike = fetch): Promise<unknown> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new LinkError('The address is not valid.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new LinkError('Only http and https addresses work.')
  const maxBytes = req.maxBytes ?? 2 * 1024 * 1024
  const resolve = req.resolve ?? systemResolve
  // One deadline for the whole request, redirects included.
  const signal = AbortSignal.timeout(req.timeoutMs ?? 8000)
  let res: Response
  let current = parsed
  let method = req.method ?? 'GET'
  let body = req.body
  let headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'LastMediaServer', ...req.headers }
  for (let hop = 0; ; hop++) {
    try {
      res = await doFetch(current, {
        method,
        redirect: 'manual',
        signal,
        headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (err) {
      const name = (err as Error).name
      throw new LinkError(name === 'TimeoutError' || name === 'AbortError' ? 'The service took too long to answer.' : "Couldn't reach the service.")
    }
    if (!REDIRECTS.has(res.status)) break
    const location = res.headers.get('location')
    if (!location) throw new LinkError('The service redirected without saying where.')
    if (hop >= MAX_REDIRECTS) throw new LinkError('The service redirected too many times.')
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new LinkError('The service redirected to an address that is not valid.')
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new LinkError('The service redirected to an address that is not http or https.')
    if (!(await isPrivateHost(parsed.hostname, resolve)) && (await isPrivateHost(next.hostname, resolve))) {
      throw new LinkError('The service redirected to a private address.')
    }
    // Keys go only to the host they were meant for; 303 asks for a plain GET.
    if (next.host !== current.host) {
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization'))
    }
    if (res.status === 303) {
      method = 'GET'
      body = undefined
    }
    await res.body?.cancel()
    current = next
  }
  if (res.status === 401 || res.status === 403) throw new LinkError('The service refused the key.')
  if (!res.ok) throw new LinkError(`The service answered with HTTP ${res.status}.`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new LinkError('The service sent too much data.')
  const reader = res.body?.getReader()
  if (!reader) throw new LinkError('The service sent an empty answer.')
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new LinkError('The service sent too much data.')
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LinkError("The service's answer wasn't valid JSON.")
  }
}

/** Short-lived memory of answers, so several apps asking about the same title don't each hit the service. */
export class TtlCache<T> {
  private items = new Map<string, { at: number; value: T }>()
  constructor(
    private readonly ttlMs: number,
    private readonly max = 500,
  ) {}

  get(key: string, now = Date.now()): T | undefined {
    const hit = this.items.get(key)
    if (!hit) return undefined
    if (now - hit.at > this.ttlMs) {
      this.items.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: string, value: T, now = Date.now()): void {
    this.items.delete(key)
    this.items.set(key, { at: now, value })
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value!)
  }
}
