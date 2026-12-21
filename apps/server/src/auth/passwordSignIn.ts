import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import { dummyPasswordHash, verifyPassword } from './password.js'
import { FixedWindowLimiter } from './rateLimit.js'
import type { UserRow } from './sessions.js'

const WINDOW_MS = 15 * 60 * 1000

export type PasswordCheck = { ok: true; user: UserRow } | { ok: false; retryAfter: number }

/** How long an address that signed in correctly stays exempt from the all-address ceiling. */
const KNOWN_GOOD_MS = 30 * 24 * 60 * 60 * 1000
const KNOWN_GOOD_MAX = 1000

/** The per-address key: IPv4 as is, IPv6 by its /64, since one home or host is handed a whole /64. */
export function limitKey(ip: string): string {
  if (!ip.includes(':')) return ip
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (v4) return v4[1]!
  const [head, tail] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail !== undefined ? (tail ? tail.split(':') : []) : []
  const groups = tail !== undefined ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left
  return `${groups.slice(0, 4).map((g) => g || '0').join(':')}::/64`
}

/**
 * Name and password sign-in, shared by the console and the sign-in page apps
 * open (oidc/), so both count against the same limits: failures per address,
 * plus a ceiling across all addresses for spread-out guessing.
 */
export class PasswordSignIn {
  private readonly perIp = new FixedWindowLimiter(10, WINDOW_MS)
  private readonly overall = new FixedWindowLimiter(100, WINDOW_MS)
  /** Addresses that signed in correctly lately: a flood of guesses from elsewhere doesn't lock them out. */
  private readonly knownGood = new Map<string, number>()

  constructor(private readonly db: Db, private readonly now: () => number = Date.now) {}

  /** `retryAfter` is 0 for a wrong name or password, or the seconds to wait when over the limit. */
  async check(name: string, password: string, ip: string): Promise<PasswordCheck> {
    const key = limitKey(ip)
    const good = (this.knownGood.get(key) ?? 0) > this.now()
    const wait = Math.max(this.perIp.retryAfter(key), good ? 0 : this.overall.retryAfter('all'))
    if (wait > 0) return { ok: false, retryAfter: wait }
    // Counted before the slow password check, so a burst of simultaneous guesses can't all slip
    // under the limit; a correct password takes its count back.
    this.perIp.hit(key)
    this.overall.hit('all')
    const user = this.db
      .select()
      .from(users)
      .where(sql`lower(${users.name}) = lower(${name})`)
      .get()
    let ok = false
    if (user?.passwordHash) {
      ok = await verifyPassword(user.passwordHash, password)
    } else {
      // Same work as a real check, so timing doesn't reveal whether the name exists.
      await verifyPassword(await dummyPasswordHash(), password)
    }
    if (!ok || !user) return { ok: false, retryAfter: 0 }
    // Only this attempt's count is taken back: a correct sign-in must not wipe the failures
    // before it, or one working account would give its address unlimited guesses at others.
    this.perIp.undo(key)
    this.overall.undo('all')
    this.rememberGood(key)
    return { ok: true, user }
  }

  /**
   * Whether the password a sign-in was checked against is still the user's. Called with no
   * await before the session or grant is made, so a password changed during the slow check
   * can't be outlived by a sign-in that used the old one.
   */
  stillCurrent(user: UserRow): boolean {
    const row = this.db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, user.id)).get()
    return !!row && row.passwordHash === user.passwordHash
  }

  private rememberGood(key: string): void {
    this.knownGood.delete(key)
    if (this.knownGood.size >= KNOWN_GOOD_MAX) this.knownGood.delete(this.knownGood.keys().next().value!)
    this.knownGood.set(key, this.now() + KNOWN_GOOD_MS)
  }
}
