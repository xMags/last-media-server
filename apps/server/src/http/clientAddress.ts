import { isIP } from 'node:net'

/**
 * The address a request really came from, for rate limiting.
 *
 * Behind a reverse proxy or tunnel every connection comes from the proxy, so
 * all outside sign-in attempts would share one limit. When the owner says the
 * server is behind one, the address the proxy reports is used instead, but
 * only when the connection itself comes from a private or loopback address
 * (where a proxy on the same machine or network sits). A request straight
 * from the internet can't choose its own address by sending the header.
 *
 * The rightmost X-Forwarded-For entry is the one the nearest proxy added;
 * entries to its left come from the client and are ignored.
 */
export function clientAddress(peer: string, forwardedFor: string | undefined, behindProxy: boolean): string {
  if (!behindProxy || !forwardedFor || !isPrivateAddress(peer)) return peer
  const last = forwardedFor.split(',').pop()?.trim() ?? ''
  const bare = stripPort(last)
  return isIP(bare) ? bare : peer
}

/** Loopback, private ranges (RFC 1918, Docker bridges), link-local, CGNAT (Tailscale), and IPv6 equivalents. */
export function isPrivateAddress(address: string): boolean {
  let a = address.toLowerCase()
  if (a.startsWith('::ffff:')) a = a.slice(7)
  if (isIP(a) === 4) {
    const [x = 0, y = 0] = a.split('.').map(Number)
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)
  }
  if (isIP(a) === 6) return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a)
  return false
}

/** `1.2.3.4:5678` and `[::1]:80` to bare addresses; plain IPv6 is left alone. */
function stripPort(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value)
  if (bracketed) return bracketed[1]!
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) return value.slice(0, value.lastIndexOf(':'))
  return value
}
