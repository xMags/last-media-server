import { isIP } from 'node:net'

/**
 * Where the proxy or tunnel in front of this server connects from. The built-in tunnel runs
 * beside the server; the owner's own proxy may be anywhere on the home network.
 */
export type ProxyPlace = 'none' | 'this-machine' | 'home-network'

/**
 * The address a request really came from, for rate limiting.
 *
 * Behind a reverse proxy or tunnel every connection comes from the proxy, so
 * all outside sign-in attempts would share one limit. When the owner says the
 * server is behind one, the address the proxy reports is used instead, but
 * only when the connection itself comes from where that proxy sits. Any other
 * request can't choose its own address by sending the header.
 *
 * The rightmost X-Forwarded-For entry is the one the nearest proxy added;
 * entries to its left come from the client and are ignored.
 */
export function clientAddress(peer: string, forwardedFor: string | undefined, proxy: ProxyPlace): string {
  if (!forwardedFor || !isProxy(peer, proxy)) return peer
  const last = forwardedFor.split(',').pop()?.trim() ?? ''
  const bare = stripPort(last)
  return isIP(bare) ? bare : peer
}

/** Whether a connection comes from where the owner's proxy or tunnel sits, so its forwarded headers count. */
export function isProxy(peer: string, proxy: ProxyPlace): boolean {
  if (proxy === 'none') return false
  return proxy === 'this-machine' ? isLoopback(peer) : isPrivateAddress(peer)
}

function isLoopback(address: string): boolean {
  const bare = withoutV4Prefix(address)
  return bare === '::1' || (isIP(bare) === 4 && bare.startsWith('127.'))
}

/** Loopback, private ranges (RFC 1918, Docker bridges), link-local, CGNAT (Tailscale), and IPv6 equivalents. */
export function isPrivateAddress(address: string): boolean {
  const a = withoutV4Prefix(address)
  if (isIP(a) === 4) {
    const [x = 0, y = 0] = a.split('.').map(Number)
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)
  }
  if (isIP(a) === 6) return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a)
  return false
}

/** An IPv4 address written as IPv6 (`::ffff:1.2.3.4`), as plain IPv4. */
function withoutV4Prefix(address: string): string {
  const lower = address.toLowerCase()
  return lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower
}

/** `1.2.3.4:5678` and `[::1]:80` to bare addresses; plain IPv6 is left alone. */
function stripPort(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value)
  if (bracketed) return bracketed[1]!
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) return value.slice(0, value.lastIndexOf(':'))
  return value
}
