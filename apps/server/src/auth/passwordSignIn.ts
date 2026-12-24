import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import { dummyPasswordHash, verifyPassword } from './password.js'
import { FixedWindowLimiter } from './rateLimit.js'
import type { UserRow } from './sessions.js'

const WINDOW_MS = 15 * 60 * 1000

export type PasswordCheck = { ok: true; user: UserRow } | { ok: false; retryAfter: number }

/** How long an address someone signed in from stays exempt from the all-address ceiling, for that person. */
const KNOWN_GOOD_MS = 30 * 24 * 60 * 60 * 1000
const KNOWN_GOOD_MAX_PER_PERSON = 50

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
  private readonly perSession = new FixedWindowLimiter(10, WINDOW_MS)
  /**
   * Addresses each person (by row id) signed in from lately, and until when they count: a flood
   * of guesses from elsewhere doesn't lock them out there. Kept per person, so signing in to
   * one's own account never lifts the ceiling on guessing at someone else's.
   */
  private readonly knownGood = new Map<number, Map<string, number>>()

  constructor(private readonly db: Db, private readonly now: () => number = Date.now) {}

  /** `retryAfter` is 0 for a wrong name or password, or the seconds to wait when over the limit. */
  async check(name: string, password: string, ip: string): Promise<PasswordCheck> {
    const key = limitKey(ip)
    const user = this.db
      .select()
      .from(users)
      .where(sql`lower(${users.name}) = lower(${name})`)
      .get()
    const good = user !== undefined && this.isKnownGood(user.id, key)
    const wait = Math.max(this.perIp.retryAfter(key), good ? 0 : this.overall.retryAfter('all'))
    if (wait > 0) return { ok: false, retryAfter: wait }
    // Counted before the slow password check, so a burst of simultaneous guesses can't all slip
    // under the limit; a correct password takes its count back.
    this.perIp.hit(key)
    this.overall.hit('all')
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
    this.rememberGood(user.id, key)
    return { ok: true, user }
  }

  /**
   * Checks the password of someone already signed in, before they change it. Limited per
   * session: whoever holds a stolen one can't use it to guess the password, and can't lock
   * the person's other sessions out either.
   */
  async confirm(user: UserRow, password: string, sessionId: string): Promise<PasswordCheck> {
    const wait = this.perSession.retryAfter(sessionId)
    if (wait > 0) return { ok: false, retryAfter: wait }

    this.perSession.hit(sessionId)
    if (!user.passwordHash || !(await verifyPassword(user.passwordHash, password))) return { ok: false, retryAfter: 0 }
    this.perSession.undo(sessionId)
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

  private isKnownGood(userId: number, address: string): boolean {
    return (this.knownGood.get(userId)?.get(address) ?? 0) > this.now()
  }

  private rememberGood(userId: number, address: string): void {
    const addresses = this.knownGood.get(userId) ?? new Map<string, number>()
    this.knownGood.set(userId, addresses)

    addresses.delete(address)
    if (addresses.size >= KNOWN_GOOD_MAX_PER_PERSON) addresses.delete(addresses.keys().next().value!)
    addresses.set(address, this.now() + KNOWN_GOOD_MS)
  }
}
