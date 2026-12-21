import { sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import { dummyPasswordHash, verifyPassword } from './password.js'
import { FixedWindowLimiter } from './rateLimit.js'
import type { UserRow } from './sessions.js'

const WINDOW_MS = 15 * 60 * 1000

export type PasswordCheck = { ok: true; user: UserRow } | { ok: false; retryAfter: number }

/**
 * Name and password sign-in, shared by the console and the sign-in page apps
 * open (oidc/), so both count against the same limits: failures per address,
 * plus a ceiling across all addresses for spread-out guessing.
 */
export class PasswordSignIn {
  private readonly perIp = new FixedWindowLimiter(10, WINDOW_MS)
  private readonly overall = new FixedWindowLimiter(100, WINDOW_MS)

  constructor(private readonly db: Db) {}

  /** `retryAfter` is 0 for a wrong name or password, or the seconds to wait when over the limit. */
  async check(name: string, password: string, ip: string): Promise<PasswordCheck> {
    const wait = Math.max(this.perIp.retryAfter(ip), this.overall.retryAfter('all'))
    if (wait > 0) return { ok: false, retryAfter: wait }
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
    if (!ok || !user) {
      this.perIp.hit(ip)
      this.overall.hit('all')
      return { ok: false, retryAfter: 0 }
    }
    this.perIp.reset(ip)
    return { ok: true, user }
  }
}
