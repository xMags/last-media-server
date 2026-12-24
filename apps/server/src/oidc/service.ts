import { generateKeyPairSync, hkdfSync } from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import Provider, { type Configuration, type InteractionResults, type JWK, type KoaContextWithOIDC } from 'oidc-provider'
import { limitKey, type PasswordSignIn } from '../auth/passwordSignIn.js'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import { getSetting, proxyPlace } from '../config/settings.js'
import type { Db } from '../db/client.js'
import { users } from '../db/schema.js'
import { clientAddress, isProxy } from '../http/clientAddress.js'
import type { Logger } from '../log.js'
import { OidcStore, storedId } from './adapter.js'
import { PAGE_HEADERS, confirmPage, deviceCodePage, deviceConfirmPage, messagePage, signInPage, signOutPage } from './pages.js'

/**
 * The server's own sign-in service, so one account (name and password on this
 * server) signs in everywhere. Apps sign in through it with OpenID Connect;
 * the protocol is entirely the oidc-provider library's. This module only
 * configures it, shows the sign-in page, and checks the password.
 *
 * It answers under /oidc on whatever address the app used to reach the
 * server, so the home network address and the outside address both work: one
 * library instance per address, all sharing the same storage.
 */

export const OIDC_PATH = '/oidc'
/** Halo, which signs in here and keeps itself signed in. */
export const HALO_CLIENT_ID = 'halo'
/** The loopback address the Halo desktop app listens on for the answer. */
export const HALO_REDIRECT_URI = 'http://127.0.0.1:17871/callback'
/** Where the Halo phone and tablet apps take the answer: their own link scheme. */
export const HALO_APP_REDIRECT_URI = 'halo://oauth/callback'
/** Where the phone and tablet apps come back to after signing out in the browser. */
export const HALO_APP_SIGNED_OUT_URI = 'halo://oauth/logout'
/** Scopes Halo asks for. */
export const HALO_SCOPES = ['openid', 'profile', 'offline_access']
/** Last Music Player, which signs in only to get its own access key (see src/lmp/signInKey.ts). */
export const LMP_CLIENT_ID = 'last-music-player'
/**
 * Where the Player listens for the answer. It takes a port the system picks; the sign-in
 * library ignores the port of a desktop app's loopback address, so these cover every port.
 */
export const LMP_REDIRECT_URIS = ['http://127.0.0.1/callback', 'http://[::1]/callback']
/** The Player needs no profile and no refresh token: its sign-in token is spent at once on a key. */
export const LMP_SCOPES = ['openid']

/** The scopes each app may be granted. */
const CLIENT_SCOPES: Record<string, string[]> = { [HALO_CLIENT_ID]: HALO_SCOPES, [LMP_CLIENT_ID]: LMP_SCOPES }

/** The app's name on the sign-in pages. */
function appNameFor(clientId: unknown): string {
  if (clientId === HALO_CLIENT_ID) return 'Halo'
  if (clientId === LMP_CLIENT_ID) return 'Last Music Player'
  return 'An app'
}

const KEY_FILE = 'oidc-signing-key.json'
/** Addresses kept at once. A made-up Host header can only push out an older instance, never grow memory. */
const MAX_INSTANCES = 8
const MAX_FORM_BYTES = 8 * 1024
const HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/

const DAY = 24 * 60 * 60
/** A TV asks for a code when its sign-in screen opens and when one runs out; this many per address is plenty. */
const DEVICE_CODES_PER_WINDOW = 20
const DEVICE_CODE_WINDOW_MS = 10 * 60 * 1000
/** Generous for a household behind one address; each started sign-in is a stored row, made before anyone gives a password. */
const SIGN_INS_PER_WINDOW = 60
const SIGN_IN_WINDOW_MS = 10 * 60 * 1000
/** Several times what an app's sign-in address needs. What it carries is stored with the row. */
const MAX_SIGN_IN_URL_LENGTH = 4096

interface Deps {
  db: Db
  secret: Buffer
  configDir: string
  log: Logger
  signIn: PasswordSignIn
}

/** The address a request reached: forwarded headers count only when the owner says a proxy sits in front. */
export function requestOrigin(headers: Record<string, string | string[] | undefined>, encrypted: boolean, behindProxy: boolean): string | null {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim()
  const proto = (behindProxy && first(headers['x-forwarded-proto'])) || (encrypted ? 'https' : 'http')
  const host = (behindProxy && first(headers['x-forwarded-host'])) || first(headers.host)
  if (proto !== 'http' && proto !== 'https') return null
  if (!host || !HOST.test(host)) return null
  return `${proto}://${host.toLowerCase()}`
}

/** The private key that signs ID tokens, made once and kept owner-only next to the server secret. */
function loadOrCreateSigningKey(configDir: string): JWK {
  const file = path.join(configDir, KEY_FILE)
  if (!fs.existsSync(file)) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = { ...(privateKey.export({ format: 'jwk' }) as JWK), kid: `k${Date.now().toString(36)}`, alg: 'RS256', use: 'sig' }
    try {
      fs.writeFileSync(file, JSON.stringify(jwk), { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  const jwk = JSON.parse(fs.readFileSync(file, 'utf8')) as JWK
  if (jwk.kty !== 'RSA' || typeof jwk.d !== 'string') throw new Error(`${KEY_FILE} is not a valid signing key. Delete it to make a new one.`)
  return jwk
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const type = req.headers['content-type'] ?? ''
  if (!type.startsWith('application/x-www-form-urlencoded')) return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_FORM_BYTES) return null
    chunks.push(chunk as Buffer)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

/** What the TV code page says after a code was refused. */
function deviceCodeError(err: Error | undefined): string | undefined {
  switch (err?.name) {
    case undefined:
      return undefined
    case 'NoCodeError':
    case 'NotFoundError':
      return "That code isn't right. Check the code on your TV."
    case 'ExpiredError':
      return 'That code has run out. Get a new one on your TV.'
    case 'AlreadyUsedError':
      return 'That code was already used. Get a new one on your TV.'
    case 'AbortedError':
      return 'Signing in the TV was cancelled.'
    default:
      return 'That code could not be checked. Try again.'
  }
}

export class SignInService {
  readonly store: OidcStore
  private readonly instances = new Map<string, { provider: Provider; handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown> }>()
  private readonly signingKey: JWK
  private readonly cookieKey: string
  /** Each new TV code is a stored row; this keeps one address from making them without end. */
  private readonly deviceCodes = new FixedWindowLimiter(DEVICE_CODES_PER_WINDOW, DEVICE_CODE_WINDOW_MS)
  /** The same for sign-ins started in a browser. */
  private readonly startedSignIns = new FixedWindowLimiter(SIGN_INS_PER_WINDOW, SIGN_IN_WINDOW_MS)

  constructor(private readonly deps: Deps) {
    this.store = new OidcStore(deps.db, deps.secret)
    this.signingKey = loadOrCreateSigningKey(deps.configDir)
    this.cookieKey = Buffer.from(hkdfSync('sha256', deps.secret, Buffer.alloc(0), 'oidc-cookie-key', 32)).toString('base64url')
  }

  private serverName(): string {
    return getSetting(this.deps.db, 'serverName')
  }

  /** The issuer apps are told to use, for a request that reached `origin`. */
  static issuerFor(origin: string): string {
    return `${origin}${OIDC_PATH}`
  }

  /** The library instance for an address, made on first use. */
  providerFor(origin: string): Provider {
    return this.instanceFor(origin).provider
  }

  private instanceFor(origin: string) {
    const found = this.instances.get(origin)
    if (found) {
      // Most recently used goes last.
      this.instances.delete(origin)
      this.instances.set(origin, found)
      return found
    }
    const provider = new Provider(SignInService.issuerFor(origin), this.configuration())
    provider.on('server_error', (_ctx, err) => this.deps.log.warn('Sign-in service error', { error: String(err) }))
    const callback = provider.callback()
    const made = { provider, handle: (req: IncomingMessage, res: ServerResponse) => callback(req, res) }
    this.instances.set(origin, made)
    while (this.instances.size > MAX_INSTANCES) {
      const oldest = this.instances.keys().next().value
      if (oldest === undefined) break
      this.instances.delete(oldest)
    }
    return made
  }

  /** Looks up an access token Halo sent: issued here, to Halo, still valid, for a person who still exists. */
  async findAccessToken(token: string): Promise<typeof users.$inferSelect | null> {
    return (await this.findClientToken(token, HALO_CLIENT_ID))?.user ?? null
  }

  /**
   * An access token issued here to `clientId`, still valid, for a person who still exists,
   * with the id it is stored under (so a caller can spend it once).
   */
  async findClientToken(token: string, clientId: string): Promise<{ user: typeof users.$inferSelect; tokenId: string } | null> {
    if (token.length > 512) return null
    // Any instance will do: tokens live in the shared storage, not in an instance.
    const provider = this.instances.values().next().value?.provider ?? this.providerFor('http://localhost')
    const found = await provider.AccessToken.find(token).catch(() => undefined)
    if (!found || found.clientId !== clientId || !found.accountId || !found.jti) return null
    const user = this.deps.db.select().from(users).where(eq(users.publicId, found.accountId)).get()
    return user ? { user, tokenId: storedId(found.jti) } : null
  }

  /** Handles a request under /oidc. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const proxy = proxyPlace(this.deps.db)
    // Forwarded host and scheme only from the owner's proxy or tunnel, never from anyone else.
    const viaProxy = isProxy(req.socket.remoteAddress ?? '', proxy)
    const origin = requestOrigin(req.headers, Boolean((req.socket as TLSSocket).encrypted), viaProxy)
    if (!origin) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Bad request')
      return
    }
    const instance = this.instanceFor(origin)
    // Koa trusts X-Forwarded-* while `proxy` is set, and reads it lazily through the request, so it
    // can't be switched per request safely. Instead, a request that didn't come through the
    // owner's proxy has those headers taken away before the library sees them.
    instance.provider.proxy = proxy !== 'none'
    if (!viaProxy) for (const h of ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'x-forwarded-port', 'forwarded']) delete req.headers[h]
    const url = new URL(req.url ?? '/', 'http://x')
    if (this.refuseTooMany(req, res, url.pathname)) return
    const interaction = /^\/oidc\/interaction\/([A-Za-z0-9_-]{1,64})(\/login|\/confirm|\/abort)?$/.exec(url.pathname)
    try {
      if (interaction) {
        await this.interaction(instance.provider, req, res, origin, interaction[1] ?? '', interaction[2] ?? '')
        return
      }
      // The library works out its mount path from originalUrl, as behind any router.
      const routed = req as IncomingMessage & { originalUrl?: string }
      routed.originalUrl = req.url
      req.url = (req.url ?? '/').slice(OIDC_PATH.length) || '/'
      await instance.handle(req, res)
    } catch (err) {
      this.deps.log.warn('Sign-in request failed', { error: String(err) })
      if (!res.headersSent) {
        res.writeHead(400, PAGE_HEADERS).end(messagePage(this.serverName(), "Sign-in didn't work", 'This sign-in has expired or was opened somewhere else. Go back to the app and try again.'))
      }
    }
  }

  /** Answers a request that would store one row too many for its address; false when it may go on. */
  private refuseTooMany(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    // The library also takes capitals and a slash at the end, so the limits have to as well.
    const endpoint = pathname.toLowerCase().replace(/\/+$/, '')

    if (endpoint === `${OIDC_PATH}/device/auth`) {
      const wait = this.countAgainst(this.deviceCodes, req)
      if (wait === 0) return false
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(wait), 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'slow_down', error_description: 'Too many sign-in codes from this network. Try again in a few minutes.' }))
      return true
    }

    if (endpoint === `${OIDC_PATH}/auth`) {
      const refuse = (status: number, text: string) => {
        res.writeHead(status, PAGE_HEADERS).end(messagePage(this.serverName(), "Sign-in didn't work", text))
        return true
      }
      // Loaded inside another page (as a picture, say) rather than opened. Not counted, or any site could use up a visitor's limit.
      const openedAs = req.headers['sec-fetch-dest']
      if (openedAs !== undefined && openedAs !== 'document') return refuse(403, 'Sign-in has to be opened as a page of its own.')
      if ((req.url ?? '').length > MAX_SIGN_IN_URL_LENGTH) return refuse(414, 'The address the app opened is too long.')
      const wait = this.countAgainst(this.startedSignIns, req)
      if (wait === 0) return false
      res.setHeader('retry-after', String(wait))
      return refuse(429, 'Too many sign-ins were started from this network. Try again in a few minutes.')
    }
    return false
  }

  /** Counts a request against its address: 0 when it is under the limit, or the seconds to wait. */
  private countAgainst(limiter: FixedWindowLimiter, req: IncomingMessage): number {
    const key = limitKey(this.addressOf(req))
    const wait = limiter.retryAfter(key)
    if (wait === 0) limiter.hit(key)
    return wait
  }

  /** Where a request really came from, for its limits. */
  private addressOf(req: IncomingMessage): string {
    const forwardedFor = req.headers['x-forwarded-for'] as string | undefined
    return clientAddress(req.socket.remoteAddress ?? 'unknown', forwardedFor, proxyPlace(this.deps.db))
  }

  /**
   * The grant that lets the app have the scopes it asked for (from the ones
   * this server offers that app), for the person signing in. Kept and extended
   * if the sign-in already has one for the same person.
   */
  private async grantFor(provider: Provider, details: Awaited<ReturnType<Provider['interactionDetails']>>, accountId: string): Promise<string> {
    const existing = details.grantId ? await provider.Grant.find(details.grantId) : undefined
    const grant = existing && existing.accountId === accountId ? existing : new provider.Grant({ accountId, clientId: String(details.params.client_id) })
    const allowed = CLIENT_SCOPES[String(details.params.client_id)] ?? []
    const asked = String(details.params.scope ?? '').split(' ').filter((s) => allowed.includes(s))
    grant.addOIDCScope(asked.join(' '))
    return grant.save()
  }

  /**
   * The sign-in pages: the name and password form, or, when this browser is
   * already signed in, a "continue as" confirmation. The library always asks
   * for one of them before an app on this device gets tokens, so another
   * program pretending to be Halo can't get in silently.
   */
  private async interaction(provider: Provider, req: IncomingMessage, res: ServerResponse, origin: string, uid: string, action: string): Promise<void> {
    // The interaction cookie ties this page to the browser that started the sign-in.
    const details = await provider.interactionDetails(req, res)
    if (details.uid !== uid) throw new Error('interaction mismatch')
    const base = `${OIDC_PATH}/interaction/${uid}`
    const appName = appNameFor(details.params.client_id)

    if (action === '/abort') {
      if (req.method !== 'GET') return this.methodNotAllowed(res)
      await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'Sign-in was cancelled.' }, { mergeWithLastSubmission: false })
      return
    }

    // A form posted from another site is refused, on top of the interaction cookie check.
    const sameSite = () => {
      const from = req.headers.origin
      if (from === undefined || from === origin) return true
      res.writeHead(403, PAGE_HEADERS).end(messagePage(this.serverName(), "Sign-in didn't work", 'That form came from another site.'))
      return false
    }
    const finish = (result: InteractionResults, merge: boolean) => provider.interactionFinished(req, res, result, { mergeWithLastSubmission: merge })

    if (details.prompt.name === 'consent') {
      const accountId = details.session?.accountId
      const user = accountId ? this.deps.db.select().from(users).where(eq(users.publicId, accountId)).get() : undefined
      if (!accountId || !user) {
        await finish({ error: 'login_required', error_description: 'Sign in again.' }, false)
        return
      }
      if (action === '') {
        if (req.method !== 'GET') return this.methodNotAllowed(res)
        res.writeHead(200, PAGE_HEADERS).end(confirmPage({ serverName: this.serverName(), appName, name: user.name, action: `${base}/confirm`, abort: `${base}/abort` }))
        return
      }
      if (action !== '/confirm' || req.method !== 'POST') return this.methodNotAllowed(res)
      if (!sameSite()) return
      await finish({ consent: { grantId: await this.grantFor(provider, details, accountId) } }, true)
      return
    }

    if (details.prompt.name !== 'login') {
      await finish({ error: 'access_denied', error_description: 'This sign-in needs a step this server does not offer.' }, false)
      return
    }

    const render = (status: number, extra: { name?: string; error?: string } = {}) => {
      res.writeHead(status, PAGE_HEADERS).end(signInPage({ serverName: this.serverName(), appName, action: `${base}/login`, abort: `${base}/abort`, ...extra }))
    }

    if (action === '') {
      if (req.method !== 'GET') return this.methodNotAllowed(res)
      return render(200)
    }

    if (action !== '/login' || req.method !== 'POST') return this.methodNotAllowed(res)
    if (!sameSite()) return
    const form = await readForm(req)
    const name = form?.get('name')?.trim().slice(0, 64) ?? ''
    const password = form?.get('password') ?? ''
    if (!name || !password || password.length > 256) return render(400, { name, error: 'Enter your name and password.' })
    const checked = await this.deps.signIn.check(name, password, this.addressOf(req))
    if (!checked.ok) {
      if (checked.retryAfter > 0) {
        res.setHeader('retry-after', String(checked.retryAfter))
        return render(429, { name, error: 'Too many attempts. Try again later.' })
      }
      return render(401, { name, error: "That name and password don't match." })
    }
    if (!this.deps.signIn.stillCurrent(checked.user)) return render(401, { name, error: "That name and password don't match." })
    this.deps.db.update(users).set({ lastActiveAt: new Date() }).where(eq(users.id, checked.user.id)).run()
    // Typing the password is the confirmation: sign in and grant the app its scopes in one step.
    const accountId = checked.user.publicId
    await finish({ login: { accountId }, consent: { grantId: await this.grantFor(provider, details, accountId) } }, false)
    // The grant was saved across awaits: if the password changed in that time, the change's
    // revocation may have run first, so revoke again rather than leave a grant from the old password.
    if (!this.deps.signIn.stillCurrent(checked.user)) this.store.revokeAccount(accountId)
  }

  private methodNotAllowed(res: ServerResponse): void {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('Method not allowed')
  }

  private configuration(): Configuration {
    const { db } = this.deps
    const serverName = () => this.serverName()
    const page = (ctx: KoaContextWithOIDC, status: number, html: string) => {
      ctx.status = status
      ctx.set(PAGE_HEADERS)
      ctx.body = html
    }
    return {
      adapter: (name: string) => this.store.adapter(name),
      clients: [
        {
          client_id: HALO_CLIENT_ID,
          client_name: 'Halo',
          application_type: 'native',
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
          response_types: ['code'],
          redirect_uris: [HALO_REDIRECT_URI, HALO_APP_REDIRECT_URI],
          post_logout_redirect_uris: [HALO_APP_SIGNED_OUT_URI],
        },
        {
          client_id: LMP_CLIENT_ID,
          client_name: 'Last Music Player',
          application_type: 'native',
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
          redirect_uris: LMP_REDIRECT_URIS,
        },
      ],
      jwks: { keys: [this.signingKey] },
      cookies: { keys: [this.cookieKey] },
      scopes: HALO_SCOPES,
      claims: { openid: ['sub'], profile: ['name', 'preferred_username'] },
      // The account id is the user's public id; a removed person is no longer found.
      findAccount: async (_ctx, sub) => {
        const user = db.select().from(users).where(eq(users.publicId, sub)).get()
        if (!user) return undefined
        return { accountId: sub, claims: () => ({ sub, name: user.name, preferred_username: user.name }) }
      },
      pkce: { required: () => true },
      interactions: { url: (_ctx, interaction) => `${OIDC_PATH}/interaction/${interaction.uid}` },
      // Halo keeps itself signed in with refresh tokens. The library only issues them for offline_access
      // asked with a consent prompt; Halo is the only client and first-party, so it always gets one.
      issueRefreshToken: async (_ctx, client) => client.clientId === HALO_CLIENT_ID && client.grantTypeAllowed('refresh_token'),
      ttl: {
        AccessToken: 60 * 60,
        AuthorizationCode: 60,
        IdToken: 60 * 60,
        Interaction: 60 * 60,
        // Refresh tokens are replaced on every use, so a device in use stays signed in until the grant ends.
        RefreshToken: 30 * DAY,
        Grant: 365 * DAY,
        Session: 30 * DAY,
        DeviceCode: 10 * 60,
      },
      features: {
        devInteractions: { enabled: false },
        revocation: { enabled: true },
        // A TV signs in with a code typed (or scanned) on a phone, then the usual sign-in pages.
        deviceFlow: {
          enabled: true,
          userCodeInputSource: (ctx, form, _out, err) => page(ctx, err ? 400 : 200, deviceCodePage(serverName(), form, deviceCodeError(err))),
          userCodeConfirmSource: (ctx, form, client, _deviceInfo, userCode) =>
            page(ctx, 200, deviceConfirmPage({ serverName: serverName(), appName: appNameFor(client.clientId), userCode, form })),
          successSource: (ctx) => page(ctx, 200, messagePage(serverName(), "You're signed in", 'Go back to your TV. Halo opens there in a moment.')),
        },
        rpInitiatedLogout: {
          enabled: true,
          logoutSource: (ctx, form) => page(ctx, 200, signOutPage(serverName(), form)),
          postLogoutSuccessSource: (ctx) => page(ctx, 200, messagePage(serverName(), "You're signed out", 'You can close this tab.')),
        },
      },
      renderError: (ctx, out) => {
        page(ctx, ctx.status >= 400 ? ctx.status : 400, messagePage(serverName(), "Sign-in didn't work", out.error_description ?? 'Go back to the app and try again.'))
      },
    }
  }
}
