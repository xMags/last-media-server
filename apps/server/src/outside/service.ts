import { eq } from 'drizzle-orm'
import { openText, sealText } from '../auth/crypto.js'
import { getSetting, setSettings } from '../config/settings.js'
import type { Db } from '../db/client.js'
import { settings } from '../db/schema.js'
import type { Logger } from '../log.js'
import { type CheckResult, checkOrigin } from './check.js'
import { type TunnelRunner, type TunnelStatus, parseTunnelToken } from './tunnel.js'

/** Kept in the settings table but outside SETTINGS, so the settings API can neither read nor write it. */
const TOKEN_KEY = 'internal.tunnelToken'
const TOKEN_PURPOSE = 'tunnel-token'

export type OutsideMode = 'off' | 'tunnel' | 'proxy'
type WayIn = Exclude<OutsideMode, 'off'>

/** Each way in keeps its own checked address, so switching between them pauses one instead of erasing it. */
const ADDRESS_KEY: Record<WayIn, string> = { tunnel: 'internal.outsideUrl.tunnel', proxy: 'internal.outsideUrl.proxy' }

export interface OutsideView {
  mode: OutsideMode
  /** The checked outside address apps get now, or '' while there is none. */
  outsideUrl: string
  /** The checked address each way in keeps while it is not the chosen one ('' when it has none). */
  saved: Record<WayIn, string>
  tunnel: TunnelStatus & { tokenSet: boolean; tunnelId: string | null }
  /** The port the tunnel's public hostname must point at (http://localhost:<port>). */
  port: number
}

export class OutsideError extends Error {}

export interface OutsideDeps {
  db: Db
  secret: Buffer
  log: Logger
  port: number
  tunnel: TunnelRunner
  fetch?: typeof fetch
}

/**
 * How this server is reached from outside the home, all set from the
 * console: the built-in Cloudflare Tunnel (token pasted by the owner, stored
 * sealed under the server secret and never sent back), or the owner's own
 * reverse proxy. Either way an address counts only once `check` proved it
 * reaches this server.
 */
export class OutsideAccess {
  private checking = false

  constructor(private readonly deps: OutsideDeps) {}

  /** At start: brings the tunnel back up if it was on. */
  resume(): void {
    this.adoptOlderSetup()
    if (getSetting(this.deps.db, 'outsideMode') !== 'tunnel') return
    const stored = this.storedToken()
    if (stored) this.deps.tunnel.start(stored.token)
  }

  view(): OutsideView {
    const stored = this.storedToken()
    return {
      mode: getSetting(this.deps.db, 'outsideMode'),
      outsideUrl: getSetting(this.deps.db, 'outsideUrl'),
      saved: { tunnel: this.savedAddress('tunnel'), proxy: this.savedAddress('proxy') },
      tunnel: { ...this.deps.tunnel.status(), tokenSet: stored !== null, tunnelId: stored?.tunnelId ?? null },
      port: this.deps.port,
    }
  }

  /**
   * Picks a way in. The one left is paused, not erased: the tunnel stops but
   * keeps its token, and each way in keeps its checked address, which comes
   * back when it is chosen again. Apps only ever get the chosen one's address,
   * so they are never handed a link through a way in that is switched off.
   */
  async setMode(mode: OutsideMode): Promise<void> {
    const before = getSetting(this.deps.db, 'outsideMode')
    if (before === mode) return
    // Synchronous, so no other request runs between these two writes.
    if (before !== 'off') this.setSavedAddress(before, getSetting(this.deps.db, 'outsideUrl'))
    setSettings(this.deps.db, { outsideMode: mode, outsideUrl: mode === 'off' ? '' : this.savedAddress(mode) })
    if (mode !== 'tunnel') await this.deps.tunnel.stop()
    if (mode === 'tunnel') this.resume()
  }

  /** Saves the tunnel token from what was pasted (the token or the whole command around it) and starts the tunnel. */
  saveToken(pasted: string): void {
    const parsed = parseTunnelToken(pasted)
    if (!parsed) throw new OutsideError("That isn't a tunnel token. Copy the command or token from the tunnel's page in Cloudflare and paste it here.")
    const previous = this.storedToken()
    const sealed = sealText(this.deps.secret, TOKEN_PURPOSE, JSON.stringify(parsed))
    this.deps.db.transaction((tx) => {
      tx.insert(settings).values({ key: TOKEN_KEY, value: sealed }).onConflictDoUpdate({ target: settings.key, set: { value: sealed } }).run()
    })
    // Another tunnel means another set of hostnames: the old address has to be checked again.
    const sameTunnel = previous?.tunnelId === parsed.tunnelId
    if (!sameTunnel) this.setSavedAddress('tunnel', '')
    const before = getSetting(this.deps.db, 'outsideMode')
    if (before === 'proxy') this.setSavedAddress('proxy', getSetting(this.deps.db, 'outsideUrl'))
    setSettings(this.deps.db, { outsideMode: 'tunnel', outsideUrl: before === 'tunnel' && sameTunnel ? getSetting(this.deps.db, 'outsideUrl') : this.savedAddress('tunnel') })
    this.deps.tunnel.start(parsed.token)
    this.deps.log.info('Tunnel token saved', { tunnel: parsed.tunnelId.slice(0, 8) })
  }

  /** Stops the tunnel and forgets its token and address. */
  async removeToken(): Promise<void> {
    // Settings first, with no await between them, then the stop: a token saved while the old
    // tunnel is shutting down then wins cleanly, instead of being erased with its tunnel left running.
    this.deps.db.delete(settings).where(eq(settings.key, TOKEN_KEY)).run()
    this.setSavedAddress('tunnel', '')
    if (getSetting(this.deps.db, 'outsideMode') === 'tunnel') setSettings(this.deps.db, { outsideMode: 'off', outsideUrl: '' })
    await this.deps.tunnel.stop()
  }

  /**
   * Checks that an address reaches this server; when it does, it becomes the
   * outside address. One check runs at a time.
   */
  async check(input: string): Promise<CheckResult> {
    const mode = getSetting(this.deps.db, 'outsideMode')
    if (mode === 'off') throw new OutsideError('Choose how this server is reached first.')
    if (this.checking) throw new OutsideError('A check is already running.')
    this.checking = true
    try {
      const result = await checkOrigin(input, this.deps.secret, this.deps.fetch ?? fetch, 10_000, this.deps.port)
      // The way in may have been switched while the check ran: the address then belongs to the one it was checked for.
      if (result.ok && getSetting(this.deps.db, 'outsideMode') === mode) setSettings(this.deps.db, { outsideUrl: result.origin })
      else if (result.ok) this.setSavedAddress(mode, result.origin)
      return result
    } finally {
      this.checking = false
    }
  }

  /** Forgets the outside address, keeping the chosen way in. */
  clearAddress(): void {
    setSettings(this.deps.db, { outsideUrl: '' })
  }

  /** The address a way in keeps while another one is chosen. */
  private savedAddress(way: WayIn): string {
    return this.deps.db.select().from(settings).where(eq(settings.key, ADDRESS_KEY[way])).get()?.value ?? ''
  }

  private setSavedAddress(way: WayIn, address: string): void {
    if (!address) {
      this.deps.db.delete(settings).where(eq(settings.key, ADDRESS_KEY[way])).run()
      return
    }
    this.deps.db.insert(settings).values({ key: ADDRESS_KEY[way], value: address }).onConflictDoUpdate({ target: settings.key, set: { value: address } }).run()
  }

  shutdown(): Promise<void> {
    return this.deps.tunnel.stop()
  }

  /**
   * Servers set up before outside access had its own page kept just an
   * address and a proxy switch. Either one means the owner's own proxy.
   */
  private adoptOlderSetup(): void {
    const chosen = this.deps.db.select().from(settings).where(eq(settings.key, 'outsideMode')).get()
    if (chosen) return
    if (getSetting(this.deps.db, 'outsideUrl') || getSetting(this.deps.db, 'behindProxy')) setSettings(this.deps.db, { outsideMode: 'proxy' })
  }

  private storedToken(): { token: string; tunnelId: string } | null {
    const row = this.deps.db.select().from(settings).where(eq(settings.key, TOKEN_KEY)).get()
    if (!row) return null
    const plain = openText(this.deps.secret, TOKEN_PURPOSE, row.value)
    if (!plain) return null
    try {
      const v = JSON.parse(plain) as { token?: unknown; tunnelId?: unknown }
      return typeof v.token === 'string' && typeof v.tunnelId === 'string' ? { token: v.token, tunnelId: v.tunnelId } : null
    } catch {
      return null
    }
  }
}
