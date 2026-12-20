import * as oidc from 'openid-client'
import { getSetting } from '../config/settings.js'
import type { Db } from '../db/client.js'
import type { Logger } from '../log.js'
import { openText, sealText } from './crypto.js'

/**
 * Single sign-on through the owner's OpenID Connect provider, using the
 * openid-client library for every protocol step (discovery, PKCE, state,
 * nonce, ID token checks). This module only holds the provider settings and
 * a cached discovery result.
 */

export const SSO_SECRET_PURPOSE = 'sso-client-secret'
/** Where providers send members back to. Register this path with the provider. */
export const SSO_CALLBACK_PATH = '/api/sso/callback'
const TIMEOUT_SECONDS = 10
const RETRY_AFTER_MS = 30_000

export interface SsoSettings {
  enabled: boolean
  issuer: string
  clientId: string
  /** Plain client secret, or '' for a public client. */
  clientSecret: string
  label: string
}

export type SsoFetch = (url: string, init: RequestInit) => Promise<Response>

export class SsoError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export class SsoService {
  private cached: { key: string; config: Promise<oidc.Configuration> } | null = null

  constructor(
    private readonly deps: { db: Db; secret: Buffer; log: Logger; fetch?: SsoFetch },
  ) {}

  settings(): SsoSettings {
    const { db, secret } = this.deps
    const sealed = getSetting(db, 'ssoClientSecret')
    return {
      enabled: getSetting(db, 'ssoEnabled'),
      issuer: getSetting(db, 'ssoIssuer'),
      clientId: getSetting(db, 'ssoClientId'),
      clientSecret: sealed ? (openText(secret, SSO_SECRET_PURPOSE, sealed) ?? '') : '',
      label: getSetting(db, 'ssoLabel'),
    }
  }

  /** On and fully set up, so the sign-in button can show. */
  ready(s: SsoSettings = this.settings()): boolean {
    return s.enabled && s.issuer !== '' && s.clientId !== ''
  }

  sealSecret(plain: string): string {
    return plain ? sealText(this.deps.secret, SSO_SECRET_PURPOSE, plain) : ''
  }

  /** The provider's configuration for the saved settings; discovered once and reused. */
  configuration(): Promise<oidc.Configuration> {
    const s = this.settings()
    if (!this.ready(s)) return Promise.reject(new SsoError('Single sign-on is off.'))
    const key = JSON.stringify([s.issuer, s.clientId, s.clientSecret])
    if (this.cached?.key !== key) {
      const config = this.discover(s.issuer, s.clientId, s.clientSecret)
      // A failure is kept briefly, so sign-in attempts while the provider is down
      // don't each send it another request; after that the next sign-in retries.
      config.catch(() => {
        setTimeout(() => {
          if (this.cached?.config === config) this.cached = null
        }, RETRY_AFTER_MS).unref()
      })
      this.cached = { key, config }
    }
    return this.cached.config
  }

  /** Runs discovery for settings that aren't saved yet, so the owner learns of a mistake before saving. */
  async test(issuer: string, clientId: string, clientSecret: string): Promise<void> {
    await this.discover(issuer, clientId, clientSecret)
  }

  forget(): void {
    this.cached = null
  }

  private async discover(issuer: string, clientId: string, clientSecret: string): Promise<oidc.Configuration> {
    const url = new URL(issuer)
    const execute = url.protocol === 'http:' ? [oidc.allowInsecureRequests] : []
    const options: oidc.DiscoveryRequestOptions = { timeout: TIMEOUT_SECONDS, execute }
    if (this.deps.fetch) options[oidc.customFetch] = this.deps.fetch
    try {
      return await oidc.discovery(url, clientId, undefined, clientSecret ? oidc.ClientSecretBasic(clientSecret) : oidc.None(), options)
    } catch (err) {
      this.deps.log.warn('Sign-on provider discovery failed', { issuer, error: String(err) })
      throw new SsoError(describe(err))
    }
  }
}

/** A short reason for the owner, without the library's internals. */
function describe(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/timed? ?out|aborted/i.test(message)) return "The provider didn't answer in time."
  if (/issuer/i.test(message)) return "The provider answered, but its issuer doesn't match this address. Use the exact issuer the provider shows."
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo/i.test(message)) return "Can't reach the provider at that address."
  return "That address doesn't look like an OpenID Connect provider."
}
