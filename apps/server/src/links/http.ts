import { lookup as dnsLookup } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'

/**
 * Requests to linked services. Every call has a deadline and a size cap, so a
 * slow or hostile service can't stall a request. Home-network addresses are
 * allowed on purpose: only the owner adds services, and home servers are the
 * usual case. Redirects are followed a few hops, as public add-ons use them
 * (Cinemeta sends catalogues to another host), but a service on the internet
 * may never lead this server to a private address, by a redirect or by its DNS.
 */

const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const PRIVATE_ADDRESS_CODE = 'EPRIVATE'
const KEY_HEADERS = new Set(['authorization', 'cookie'])
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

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

type LookupCallback = (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void
const dnsLookupAny = dnsLookup as (hostname: string, options: unknown, callback: LookupCallback) => void

/**
 * The lookup used when a socket opens, refusing private addresses. A check made
 * before the request can be fooled by a name that answers with a public address
 * first and a home address a moment later; this one runs on the very address
 * about to be dialled.
 */
function publicOnlyLookup(hostname: string, options: unknown, callback: LookupCallback): void {
  dnsLookupAny(hostname, options, (err, address, family) => {
    if (err) return callback(err, address, family)
    const list = Array.isArray(address) ? (address as Array<{ address: string }>) : [{ address: address as string }]
    if (list.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error('private address refused'), { code: PRIVATE_ADDRESS_CODE }), address, family)
    }
    callback(null, address, family)
  })
}

const publicOnlyAgent = new Agent({ connect: { lookup: publicOnlyLookup as never } })

/**
 * fetch that reaches only public addresses, checked as each socket connects.
 * Redirects are followed by hand so a hop to a literal home address (which
 * needs no lookup) is refused too. For requests no owner chose the target of:
 * catalogue artwork, and linked services on the internet.
 */
export const publicOnlyFetch: FetchLike = async (input, init) => {
  let url = new URL(String(input instanceof Request ? input.url : input))
  for (let hop = 0; ; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && isPrivateAddress(host)) throw new LinkError('The address is on a private network.')
    const res = (await undiciFetch(url, { ...(init as object), redirect: 'manual', dispatcher: publicOnlyAgent } as never)) as unknown as Response
    const location = REDIRECTS.has(res.status) ? res.headers.get('location') : null
    if (!location || init?.redirect === 'manual') return res
    if (hop >= MAX_REDIRECTS) throw new LinkError('The service redirected too many times.')
    await res.body?.cancel()
    url = new URL(location, url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new LinkError('The service redirected to an address that is not http or https.')
  }
}

export type Resolve = (host: string) => Promise<string[]>
const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

/** Every address the host has: itself when it is a number, none when it can't be looked up. */
async function addressesOf(host: string, resolve: Resolve): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return [bare]
  return resolve(bare).catch(() => [])
}

/** Names only a home network's own DNS answers, so nobody outside decides where they lead. */
const HOME_ONLY_NAME = /^[^.]+$|\.(?:local|localdomain|lan|home|internal|home\.arpa)$/i

/**
 * Whether a service is on the home network, for the moment it is linked; null when
 * its name can't be looked up. A name with public addresses as well counts as public:
 * whoever runs its DNS could have added the private one to get at the home network.
 */
export async function isHomeService(url: string, resolve: Resolve = systemResolve): Promise<boolean | null> {
  const host = URL.parse(url)?.hostname
  if (!host) return null

  const addresses = await addressesOf(host, resolve)
  if (addresses.length === 0) return null
  if (HOME_ONLY_NAME.test(host)) return addresses.some(isPrivateAddress)
  return addresses.every(isPrivateAddress)
}

export class LinkError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface LinkRequest {
  method?: 'GET' | 'HEAD' | 'POST'
  body?: unknown
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  /** Looks up a host's addresses, to tell home services from public ones; the system resolver by default. */
  resolve?: Resolve
  /**
   * Whether the service was on the home network when the owner linked it. Only then may the
   * request reach private addresses. Left out, it is looked up now, as for a new service.
   */
  onHomeNetwork?: boolean
  /** With `onHomeNetwork`: the one host that may be private. Left out, any address the service leads to may be. */
  homeHost?: string
}

export type FetchLike = typeof fetch

/** A linked service's answer to a request, as JSON; one deadline covers all of it. */
export async function fetchJson(url: string, req: LinkRequest = {}, doFetch?: FetchLike): Promise<unknown> {
  const res = await openAnswer(url, { ...req, signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS) }, doFetch)
  if (res.status === 401 || res.status === 403) throw new LinkError('The service refused the key.')
  if (!res.ok) throw new LinkError(`The service answered with HTTP ${res.status}.`)
  const answer = await readAnswer(res, req.maxBytes ?? DEFAULT_MAX_BYTES)
  try {
    return JSON.parse(answer.toString('utf8'))
  } catch {
    throw new LinkError("The service's answer wasn't valid JSON.")
  }
}

/**
 * Sends a request and returns the answer with its body unread, whatever its status. `signal`
 * ends the request and the body alike. Redirects are followed under the rules above.
 *
 * `doFetch` is for tests. Without it, a service on the home network (as the owner
 * linked it) is fetched normally, and one on the internet through publicOnlyFetch,
 * so neither it nor a redirect can be turned towards the home network later.
 */
export async function openAnswer(url: string, req: LinkRequest & { signal: AbortSignal }, doFetch?: FetchLike): Promise<Response> {
  let current: URL
  try {
    current = new URL(url)
  } catch {
    throw new LinkError('The address is not valid.')
  }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new LinkError('Only http and https addresses work.')
  const resolve = req.resolve ?? systemResolve
  const onHomeNetwork = req.onHomeNetwork ?? (await isHomeService(url, resolve)) ?? false
  const mayBePrivate = (target: URL) => onHomeNetwork && (req.homeHost === undefined || target.hostname === req.homeHost)
  let method = req.method ?? 'GET'
  let body = req.body
  let headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'LastMediaServer', ...req.headers }
  for (let hop = 0; ; hop++) {
    const send: FetchLike = doFetch ?? (mayBePrivate(current) ? fetch : publicOnlyFetch)
    let res: Response
    try {
      res = await send(current, {
        method,
        redirect: 'manual',
        signal: req.signal,
        headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (err) {
      throw asLinkError(err)
    }
    if (!REDIRECTS.has(res.status)) return res
    await res.body?.cancel()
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
    if (!mayBePrivate(next) && (await addressesOf(next.hostname, resolve)).some(isPrivateAddress)) {
      throw new LinkError('The service redirected to a private address.')
    }
    // Keys go only to the host they were meant for, and never on from https to plain http; 303 asks for a plain GET.
    const losesEncryption = current.protocol === 'https:' && next.protocol === 'http:'
    if (next.host !== current.host || losesEncryption) {
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !KEY_HEADERS.has(k.toLowerCase())))
    }
    if (res.status === 303) {
      if (method === 'POST') method = 'GET'
      body = undefined
    }
    current = next
  }
}

/** The whole body of an answer, refused when it is larger than `maxBytes`. */
export async function readAnswer(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) {
    await res.body?.cancel()
    throw new LinkError('The service sent too much data.')
  }
  const reader = res.body?.getReader()
  if (!reader) throw new LinkError('The service sent an empty answer.')
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks)
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new LinkError('The service sent too much data.')
    }
    chunks.push(value)
  }
}

/** Why a request failed, in words for the owner. */
function asLinkError(err: unknown): LinkError {
  if (err instanceof LinkError) return err
  if (isPrivateRefusal(err)) {
    return new LinkError('That name leads to a private network. For a service at home, use its IP address, such as http://192.168.1.5:8080.')
  }
  const name = (err as Error).name
  return new LinkError(name === 'TimeoutError' || name === 'AbortError' ? 'The service took too long to answer.' : "Couldn't reach the service.")
}

/** Whether publicOnlyFetch gave up because the name led to a private address. */
function isPrivateRefusal(err: unknown): boolean {
  const cause = (err as Error).cause as NodeJS.ErrnoException | undefined
  return cause?.code === PRIVATE_ADDRESS_CODE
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

/** Room for a few hundred ordinary answers, or for eight of the largest a service may send. */
const ANSWER_CACHE_CHARACTERS = 16 * 1024 * 1024

/**
 * The same for whole answers, limited by their total length instead of their number: one can
 * be 2 MB, so a thousand of them would fill the memory. Kept as text, which is what is counted.
 */
export class AnswerCache<T> {
  private readonly items = new Map<string, { at: number; text: string }>()
  private characters = 0

  constructor(
    private readonly ttlMs: number,
    private readonly maxCharacters = ANSWER_CACHE_CHARACTERS,
  ) {}

  get(key: string, now = Date.now()): T | undefined {
    const hit = this.items.get(key)
    if (!hit) return undefined
    if (now - hit.at > this.ttlMs) {
      this.remove(key)
      return undefined
    }
    return JSON.parse(hit.text) as T
  }

  set(key: string, value: T, now = Date.now()): void {
    this.remove(key)
    const text = JSON.stringify(value)
    this.items.set(key, { at: now, text })
    this.characters += key.length + text.length
    for (const oldest of this.items.keys()) {
      if (this.characters <= this.maxCharacters) break
      this.remove(oldest)
    }
  }

  private remove(key: string): void {
    const item = this.items.get(key)
    if (!item) return
    this.items.delete(key)
    this.characters -= key.length + item.text.length
  }
}
