import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import net from 'node:net'
import readline from 'node:readline'
import type { Logger } from '../log.js'

/**
 * The built-in Cloudflare Tunnel: runs `cloudflared` with the owner's tunnel
 * token, so the server is reachable at their domain with no router changes
 * and no second container. The token is handed over in the child's
 * environment, never on its command line, so it doesn't show in a process list.
 *
 * Whether the tunnel is up comes from cloudflared's own `/ready` endpoint on a
 * loopback port. A tunnel that exits is started again, waiting longer after
 * each failure (2 s doubling to a minute), until it's stopped.
 */

export type TunnelState = 'off' | 'starting' | 'connected' | 'retrying' | 'failed'

export interface TunnelStatus {
  state: TunnelState
  /** Why it isn't connected, in words for the owner; null when nothing is wrong. */
  error: string | null
  /** When the current state began. */
  since: Date | null
}

export interface TunnelDeps {
  /** Path of the cloudflared program. */
  binary: string
  log: Logger
  now: () => Date
  spawn?: typeof nodeSpawn
  fetch?: typeof fetch
  /** How often /ready is asked, in ms. */
  pollMs?: number
  /** First wait before a restart, in ms; it doubles up to 60 s. */
  backoffMs?: number
}

const MAX_BACKOFF_MS = 60_000
/** Connected this long, a later failure starts the waits from the beginning again. */
const STABLE_MS = 60_000

/** What a Cloudflare tunnel token holds: account, tunnel id and secret, as base64 JSON. */
export interface TunnelToken {
  token: string
  tunnelId: string
}

/**
 * Finds the tunnel token in what the owner pasted. Cloudflare's dashboard
 * shows it inside a command (`cloudflared service install <token>` or a
 * `docker run ... --token <token>` line), so the whole command is accepted too.
 */
export function parseTunnelToken(pasted: string): TunnelToken | null {
  const candidates = pasted.match(/eyJ[A-Za-z0-9+/_=-]{40,}/g) ?? []
  for (const token of candidates.sort((a, b) => b.length - a.length)) {
    try {
      const json = JSON.parse(Buffer.from(token.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
      const tunnelId = json.t
      if (typeof json.a === 'string' && typeof json.s === 'string' && typeof tunnelId === 'string' && /^[0-9a-f-]{36}$/i.test(tunnelId)) {
        return { token, tunnelId }
      }
    } catch {
      // Not this one.
    }
  }
  return null
}

/** cloudflared's error lines, in words for the owner. Unknown lines become a general message. */
export function explainTunnelError(line: string): string {
  if (/unauthorized|invalid tunnel secret|invalid token|tunnel not found|failed to get tunnel|failed to unmarshal|provided Tunnel token is not valid/i.test(line)) {
    return "Cloudflare refused this token. Copy it again from the tunnel's page in Cloudflare."
  }
  if (/no such host|lookup .* on|dial tcp|failed to dial|i\/o timeout|network is unreachable|connection refused|context deadline exceeded|TLS handshake/i.test(line)) {
    return "This server can't reach Cloudflare. Check its internet connection; it keeps trying."
  }
  return 'The tunnel stopped unexpectedly. It keeps trying.'
}

export class TunnelRunner {
  private child: ChildProcess | null = null
  private token: string | null = null
  private current: TunnelStatus = { state: 'off', error: null, since: null }
  private poll: NodeJS.Timeout | null = null
  private restart: NodeJS.Timeout | null = null
  private failures = 0
  private connectedAt: number | null = null
  /** Bumped on every start and stop, so callbacks of an older run can tell they're stale. */
  private generation = 0

  constructor(private readonly deps: TunnelDeps) {}

  status(): TunnelStatus {
    return { ...this.current }
  }

  /** Starts the tunnel with this token; a running tunnel with another token is replaced. */
  start(token: string): void {
    if (this.token === token && this.current.state !== 'off' && this.current.state !== 'failed') return
    this.halt()
    this.token = token
    this.failures = 0
    void this.launch(this.generation)
  }

  /** Stops the tunnel and waits for cloudflared to exit (5 s, then it's killed). */
  async stop(): Promise<void> {
    const child = this.child
    this.halt()
    this.token = null
    this.set('off', null)
    if (!child || child.exitCode !== null) return
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5_000)
      child.once('exit', () => {
        clearTimeout(kill)
        resolve()
      })
    })
  }

  /** Forgets the current run: timers off, child asked to exit. */
  private halt(): void {
    this.generation++
    if (this.poll) clearInterval(this.poll)
    if (this.restart) clearTimeout(this.restart)
    this.poll = null
    this.restart = null
    this.connectedAt = null
    if (this.child && this.child.exitCode === null) this.child.kill('SIGTERM')
    this.child = null
  }

  private set(state: TunnelState, error: string | null): void {
    if (this.current.state === state && this.current.error === error) return
    this.current = { state, error, since: this.deps.now() }
  }

  private async launch(gen: number): Promise<void> {
    const token = this.token
    if (!token) return
    this.set(this.failures ? 'retrying' : 'starting', this.current.error)
    const port = await freePort()
    if (gen !== this.generation) return
    const spawn = this.deps.spawn ?? nodeSpawn
    let lastError: string | null = null
    let child: ChildProcess
    try {
      child = spawn(this.deps.binary, ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--metrics', `127.0.0.1:${port}`, 'run'], {
        // Only what cloudflared needs; the server's own environment stays out.
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', TUNNEL_TOKEN: token },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      this.fail(err)
      return
    }
    this.child = child
    child.once('error', (err) => {
      if (gen === this.generation) this.fail(err)
    })
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      readline.createInterface({ input: stream }).on('line', (line) => {
        if (/\b(ERR|FTL)\b/.test(line)) {
          lastError = line
          this.deps.log.debug('Tunnel', { line: line.slice(0, 300) })
        }
      })
    }
    child.once('exit', (code) => {
      if (gen !== this.generation) return
      if (this.poll) clearInterval(this.poll)
      this.poll = null
      this.child = null
      if (this.connectedAt !== null && this.deps.now().getTime() - this.connectedAt >= STABLE_MS) this.failures = 0
      this.connectedAt = null
      this.failures++
      const wait = Math.min(MAX_BACKOFF_MS, (this.deps.backoffMs ?? 2_000) * 2 ** (this.failures - 1))
      this.deps.log.warn('Tunnel stopped; starting it again', { code, inSeconds: Math.round(wait / 1000) })
      this.set('retrying', lastError ? explainTunnelError(lastError) : 'The tunnel stopped unexpectedly. It keeps trying.')
      this.restart = setTimeout(() => void this.launch(gen), wait)
    })
    const fetchFn = this.deps.fetch ?? fetch
    this.poll = setInterval(async () => {
      try {
        const res = await fetchFn(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2_000) })
        if (gen !== this.generation) return
        if (res.ok) {
          if (this.current.state !== 'connected') {
            this.connectedAt = this.deps.now().getTime()
            this.deps.log.info('Tunnel connected')
          }
          this.set('connected', null)
        } else if (this.current.state === 'connected') {
          this.connectedAt = null
          this.set('retrying', lastError ? explainTunnelError(lastError) : 'Reconnecting to Cloudflare.')
        } else if (lastError) {
          // Still running but failing (cloudflared retries by itself): not connected, and why.
          this.set('retrying', explainTunnelError(lastError))
        }
      } catch {
        // Not listening yet, or exiting; the exit handler deals with the latter.
      }
    }, this.deps.pollMs ?? 2_000)
  }

  /** A launch that can't work at all (program missing): no retries until started again. */
  private fail(err: unknown): void {
    const code = (err as NodeJS.ErrnoException).code
    this.halt()
    this.deps.log.error('Tunnel could not start', { code })
    this.set('failed', code === 'ENOENT' ? "The tunnel program isn't part of this install. Use the official Docker image." : 'The tunnel could not start.')
  }
}

/** A free loopback port for cloudflared's ready endpoint. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      srv.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}
