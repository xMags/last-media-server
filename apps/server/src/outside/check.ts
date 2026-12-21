import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Proves that an address reaches this server, not just some server: the
 * server asks `<address>/outside-check/<random>` through the internet and
 * expects back an HMAC of that random value under its own secret. Only a
 * server holding the secret can answer, so a proxy pointed at the wrong
 * place, or a stale DNS record, fails the check.
 *
 * The answering route is public and stateless. Anyone can ask it, and all
 * they learn is an HMAC under a purpose no other part of the server uses.
 */

export const CHECK_PATH = '/outside-check/'
const PURPOSE = 'outside-check:'
export const CHECK_NONCE = /^[A-Za-z0-9_-]{22,64}$/

export function checkProof(secret: Buffer, nonce: string): string {
  return createHmac('sha256', secret).update(PURPOSE + nonce).digest('base64url')
}

export type CheckFailure = 'address' | 'dns' | 'unreachable' | 'tls' | 'tunnel_down' | 'hostname_not_routed' | 'proxy_error' | 'other_server' | 'redirect'

export type CheckResult = { ok: true; origin: string } | { ok: false; origin: string | null; reason: CheckFailure; message: string }

const messages = (port: number): Record<CheckFailure, string> => ({
  address: 'That isn\'t a web address. Enter a domain such as media.example.com.',
  dns: "That domain doesn't point anywhere yet. Add its DNS record, or wait a few minutes after adding it.",
  unreachable: "Nothing answered at that domain. Check that it points at this server and that the router forwards ports 80 and 443.",
  tls: "The domain answered, but its HTTPS certificate isn't valid yet. Your proxy may still be getting one; try again in a minute.",
  tunnel_down: 'Cloudflare has no connection from this server for that domain. Check that the tunnel shows Connected, and that the hostname belongs to this tunnel.',
  hostname_not_routed: `Cloudflare knows the domain but doesn't send it to this tunnel. Add it as a public hostname of the tunnel, with the service http://localhost:${port}.`,
  proxy_error: "The domain answered, but its proxy couldn't reach this server. Check the address it forwards to.",
  other_server: 'That domain reaches a different server, not this one. Check where it points.',
  redirect: 'That address redirects somewhere else. Enter the address that serves the console itself.',
})

/**
 * The origin an owner typed, in a canonical form: scheme added when missing,
 * path, query and trailing dots dropped. Only http and https, no credentials.
 */
export function normalizeOrigin(input: string, defaultScheme: 'https' | 'http' = 'https'): string | null {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > 512) return null
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`)
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || !u.hostname.includes('.')) return null
    u.hostname = u.hostname.replace(/\.+$/, '')
    return u.origin
  } catch {
    return null
  }
}

function failure(port: number) {
  return (origin: string | null, reason: CheckFailure): CheckResult => ({ ok: false, origin, reason, message: messages(port)[reason] })
}

/** Walks an error's cause chain for the first system or TLS error code. */
function errorCode(err: unknown): string {
  let e: unknown = err
  for (let i = 0; i < 5 && e; i++) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string') return code
    e = (e as { cause?: unknown }).cause
  }
  return (err as Error | undefined)?.name ?? ''
}

export async function checkOrigin(input: string, secret: Buffer, fetchFn: typeof fetch = fetch, timeoutMs = 10_000, port = 4810): Promise<CheckResult> {
  const fail = failure(port)
  const origin = normalizeOrigin(input)
  if (!origin) return fail(null, 'address')
  const nonce = randomBytes(24).toString('base64url')
  let res: Response
  try {
    res = await fetchFn(`${origin}${CHECK_PATH}${nonce}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') return fail(origin, 'dns')
    if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_SSL|HOSTNAME_MISMATCH|ALTNAME/i.test(code)) return fail(origin, 'tls')
    return fail(origin, 'unreachable')
  }
  if (res.status >= 300 && res.status < 400) return fail(origin, 'redirect')
  if (res.status === 530 || res.status === 1033) {
    // Cloudflare's "origin unreachable": either no tunnel connection, or the hostname isn't routed to one.
    const body = await res.text().catch(() => '')
    return fail(origin, /1033|Argo Tunnel|tunnel/i.test(body) ? 'tunnel_down' : 'hostname_not_routed')
  }
  if (res.status === 404 && res.headers.get('server')?.toLowerCase() === 'cloudflare' && !res.headers.get('x-lms-check')) return fail(origin, 'hostname_not_routed')
  if (res.status === 502 || res.status === 503 || res.status === 504) return fail(origin, 'proxy_error')
  let proof: unknown
  try {
    proof = ((await res.json()) as { proof?: unknown }).proof
  } catch {
    return fail(origin, 'other_server')
  }
  const expected = Buffer.from(checkProof(secret, nonce))
  const got = Buffer.from(typeof proof === 'string' ? proof : '')
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return fail(origin, 'other_server')
  return { ok: true, origin }
}
