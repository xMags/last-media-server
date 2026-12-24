import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import { isPrivateAddress } from '../links/http.js'
import { dummyPasswordHash, verifyPassword } from './password.js'
import { FixedWindowLimiter } from './rateLimit.js'
import type { UserRow } from './sessions.js'

const WINDOW_MS = 15 * 60 * 1000
const GUESSES_PER_ADDRESS = 10
/** Wrong passwords one name may get from strangers' addresses, however many they use. */
const GUESSES_PER_NAME = 100
/**
 * Past that, a network that has barely tried still gets in, so somebody signing in on a new
 * device isn't kept out by a flood from elsewhere. This has a limit of its own, because an
 * attacker with very many networks would otherwise have no limit at all.
 */
const TRIES_PER_NEW_NETWORK = 3
const GUESSES_FROM_NEW_NETWORKS = 300
/** Password checks for strangers running at once. Each takes a processor and 19 MB, which playback needs too. */
const MAX_CHECKS_AT_ONCE = 20
const BUSY_RETRY_SECONDS = 5

export type PasswordCheck = { ok: true; user: UserRow } | { ok: false; retryAfter: number }

/** How long an address someone signed in from stays exempt from the limits on their name. */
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

/** The network an address belongs to: what one customer or small host is usually given, a /24 or an IPv6 /48. */
function networkOf(address: string): string {
  return address.includes(':') ? address.split(':').slice(0, 3).join(':') : address.split('.').slice(0, 3).join('.')
}

const networkKey = (name: string, address: string) => `${networkOf(address)} ${name}`

interface Attempt {
  /** As typed, whether or not anyone has it, so the limits don't tell which names exist. */
  name: string
  address: string
  /** From the home network, or from where this person signed in lately. */
  isTrusted: boolean
}

type Counter = [limiter: FixedWindowLimiter, key: string]

/**
 * Name and password sign-in, shared by the console and the sign-in page apps
 * open (oidc/), so both count against the same limits: failures per address,
 * plus a limit per name on guessing spread over many addresses.
 */
export class PasswordSignIn {
  private readonly perAddress = new FixedWindowLimiter(GUESSES_PER_ADDRESS, WINDOW_MS)
  private readonly perName = new FixedWindowLimiter(GUESSES_PER_NAME, WINDOW_MS)
  private readonly perNetwork = new FixedWindowLimiter(TRIES_PER_NEW_NETWORK, WINDOW_MS)
  private readonly fromNewNetworks = new FixedWindowLimiter(GUESSES_FROM_NEW_NETWORKS, WINDOW_MS)
  private readonly perSession = new FixedWindowLimiter(10, WINDOW_MS)
  private strangersBeingChecked = 0
  /**
   * Addresses each person (by row id) signed in from lately, and until when they count: a flood
   * of guesses from elsewhere doesn't lock them out there. Kept per person, so signing in to
   * one's own account never lifts the limit on guessing at someone else's.
   */
  private readonly knownGood = new Map<number, Map<string, number>>()

  constructor(private readonly db: Db, private readonly now: () => number = Date.now) {}

  /** `retryAfter` is 0 for a wrong name or password, or the seconds to wait when over the limit. */
  async check(name: string, password: string, ip: string): Promise<PasswordCheck> {
    const address = limitKey(ip)
    const user = this.db
      .select()
      .from(users)
      .where(sql`lower(${users.name}) = lower(${name})`)
      .get()
    const isTrusted = isPrivateAddress(ip) || (user !== undefined && this.isKnownGood(user.id, address))
    const attempt: Attempt = { name: name.trim().toLowerCase(), address, isTrusted }
    const wait = this.waitFor(attempt)
    if (wait > 0) return { ok: false, retryAfter: wait }

    // Counted before the slow password check, so a burst of simultaneous guesses can't all slip
    // under the limit; a correct password takes its count back.
    const counters = this.countersFor(attempt)
    for (const [limiter, key] of counters) limiter.hit(key)
    if (!(await this.isRightPassword(user, password, isTrusted)) || !user) return { ok: false, retryAfter: 0 }

    // Only this attempt's count is taken back: a correct sign-in must not wipe the failures
    // before it, or one working account would give its address unlimited guesses at others.
    for (const [limiter, key] of counters) limiter.undo(key)
    this.rememberGood(user.id, address)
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

  /** Seconds until this attempt may be made; 0 when it may be made now. */
  private waitFor({ name, address, isTrusted }: Attempt): number {
    const ownWait = this.perAddress.retryAfter(address)
    if (ownWait > 0 || isTrusted) return ownWait
    if (this.strangersBeingChecked >= MAX_CHECKS_AT_ONCE) return BUSY_RETRY_SECONDS
    if (this.perName.retryAfter(name) === 0) return 0
    return Math.max(this.perNetwork.retryAfter(networkKey(name, address)), this.fromNewNetworks.retryAfter(name))
  }

  private countersFor({ name, address, isTrusted }: Attempt): Counter[] {
    const own: Counter = [this.perAddress, address]
    if (isTrusted) return [own]
    const shared = this.perName.retryAfter(name) === 0 ? this.perName : this.fromNewNetworks
    return [own, [this.perNetwork, networkKey(name, address)], [shared, name]]
  }

  private async isRightPassword(user: UserRow | undefined, password: string, isTrusted: boolean): Promise<boolean> {
    if (!isTrusted) this.strangersBeingChecked += 1
    try {
      if (user?.passwordHash) return await verifyPassword(user.passwordHash, password)
      // Same work as a real check, so timing doesn't reveal whether the name exists.
      await verifyPassword(await dummyPasswordHash(), password)
      return false
    } finally {
      if (!isTrusted) this.strangersBeingChecked -= 1
    }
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
