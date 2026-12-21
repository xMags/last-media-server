import { eq } from 'drizzle-orm'
import type { MiddlewareHandler } from 'hono'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import type { SignInService } from '../oidc/service.js'

/**
 * Signing in to Halo with this server. Halo signs in through the server's own
 * sign-in service (oidc/) in the browser, with the person's name and password
 * on this server, and sends the access token it got as a bearer token. This
 * only checks that token: issued here, to Halo, still valid, and for someone
 * who still has an account. Nobody else gets in.
 */

export interface HaloUser {
  /** The users row; never sent to the app. */
  rowId: number
  /** What the app sees as the account id. */
  publicId: string
  name: string
  createdAt: number
}

export interface HaloAuthVariables {
  haloUser: HaloUser
}

export class HaloAuth {
  constructor(private readonly deps: { db: Db; oidc: SignInService; now: () => Date }) {}

  /** The person a bearer token belongs to, or null for any token that does not pass every check. */
  async verify(token: string): Promise<HaloUser | null> {
    const user = await this.deps.oidc.findAccessToken(token)
    if (!user) return null
    return { rowId: user.id, publicId: user.publicId, name: user.name, createdAt: user.createdAt.getTime() }
  }

  /** Rejects requests without a valid token with Halo's own 401 answer. */
  middleware(): MiddlewareHandler<{ Variables: HaloAuthVariables }> {
    return async (c, next) => {
      const header = c.req.header('authorization')
      const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null
      const user = token ? await this.verify(token) : null
      if (!user) return c.json({ error: 'unauthorized' }, 401)
      const now = this.deps.now()
      if (now.getTime() - (this.lastSeen.get(user.rowId) ?? 0) >= 60_000) {
        this.lastSeen.set(user.rowId, now.getTime())
        this.deps.db.update(users).set({ lastActiveAt: now }).where(eq(users.id, user.rowId)).run()
      }
      c.set('haloUser', user)
      await next()
    }
  }

  /** When each person was last marked active, so a busy app writes that at most once a minute. */
  private lastSeen = new Map<number, number>()
}
