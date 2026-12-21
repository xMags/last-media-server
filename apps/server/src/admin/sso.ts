import { and, eq, gt, inArray } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import * as oidc from 'openid-client'
import { z } from 'zod'
import { openText, sealText } from '../auth/crypto.js'
import { SESSION_COOKIE, createSession, resolveSession } from '../auth/sessions.js'
import { SSO_CALLBACK_PATH, SsoError } from '../auth/sso.js'
import { HALO_REDIRECT_URI } from '../halo/auth.js'
import { sha256Hex } from '../auth/tokens.js'
import { getSetting, setSettings } from '../config/settings.js'
import type { AppDeps, AppEnv } from '../context.js'
import type { Db } from '../db/client.js'
import { invites, sessions, userIdentities, users } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { publicOrigin } from '../surfaces/common.js'
import { isHttps, requireOwner, setSessionCookie } from './middleware.js'

/**
 * Single sign-on for members, invite only. The owner sends a member a one-time
 * invite link; signing in through it binds the member's provider account
 * (issuer + subject). After that the member signs in with the provider alone.
 * Accounts nobody invited are refused.
 *
 * The owner can link a provider account too, from the console while signed
 * in, so they can sign in to Halo like a member. That link is for apps only:
 * the owner keeps signing in to the console with their password.
 *
 * The flow's state, nonce and PKCE verifier live in a short-lived cookie,
 * sealed with the server secret, so no server-side table is needed and a
 * restart only cancels sign-ins that are halfway through.
 */

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const FLOW_COOKIE = 'lms_sso'
const FLOW_PURPOSE = 'sso-flow'
const FLOW_TTL_MS = 10 * 60 * 1000
/** Invite tokens are 32 random bytes in base64url. */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/

/** Why a sign-in ended; the console turns each into a sentence. */
type Failure = 'disabled' | 'invite_invalid' | 'provider_unreachable' | 'provider_refused' | 'cancelled' | 'expired' | 'not_invited' | 'account_in_use' | 'owner_password'

interface Flow {
  state: string
  nonce: string
  verifier: string
  redirectUri: string
  /** Hash of the invite token, when this sign-in came from an invite. */
  invite: string | null
  /**
   * The owner's public id, when the owner is linking their own account. Set
   * only after the owner's session was checked at the start: the session
   * cookie is SameSite=Strict, so it doesn't come back with the provider's
   * redirect, and this sealed cookie carries the check across.
   */
  linkOwner: string | null
  expiresAt: number
}

const FlowShape = z.object({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  redirectUri: z.string().url(),
  invite: z.string().nullable(),
  linkOwner: z.string().nullable().default(null),
  expiresAt: z.number(),
})

const ConfigBody = z.object({
  enabled: z.boolean(),
  issuer: z.union([z.literal(''), z.string().trim().url().max(512).regex(/^https?:\/\//, 'Use an http or https address.')]),
  clientId: z.string().trim().max(512),
  /** Left out keeps the saved secret; '' clears it (a public client). */
  clientSecret: z.string().max(2048).optional(),
  label: z.string().trim().min(1).max(40),
  /** The provider's client id for the Halo app; left out keeps the saved one, '' turns Halo sign-in off. */
  haloClientId: z.string().trim().max(512).optional(),
})

function liveInvite(db: Db, tokenHash: string, now: Date) {
  return db
    .select({ invite: invites, user: users })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(and(eq(invites.tokenHash, tokenHash), gt(invites.expiresAt, now)))
    .get()
}

/** Ends members' console sessions. Their keys keep working. */
function endMemberSessions(db: Db): void {
  const members = db.select({ id: users.id }).from(users).where(eq(users.role, 'member'))
  db.delete(sessions).where(inArray(sessions.userId, members)).run()
}

export function ssoRoutes(deps: AppDeps) {
  const { db, sso } = deps
  const app = new Hono<AppEnv>()

  const fail = (c: Context, why: Failure) => c.redirect(`/?sso_error=${why}`, 302)
  /** Where linking the owner's account ends: back on Settings, with the outcome. */
  const linkDone = (c: Context, outcome: Failure | 'linked') => c.redirect(`/settings?sso_link=${outcome}`, 302)
  const callbackUrl = (c: Context) => `${publicOrigin(c)}${SSO_CALLBACK_PATH}`

  /** Public: whether to show the sign-in button, and its words. */
  app.get('/', (c) => {
    const s = sso.settings()
    return c.json({ enabled: sso.ready(s), label: s.label })
  })

  /** Public: what an invite link is for, so its page can greet the person. */
  app.get('/invite/:token', (c) => {
    const token = c.req.param('token')
    const found = INVITE_TOKEN.test(token) ? liveInvite(db, sha256Hex(token), deps.now()) : undefined
    if (!found) throw new ApiError(404, 'invite_invalid', 'This invite has expired or was already used.')
    const s = sso.settings()
    return c.json({ serverName: getSetting(db, 'serverName'), name: found.user.name, label: s.label, enabled: sso.ready(s) })
  })

  app.get('/start', async (c) => {
    const linking = c.req.query('link') === 'owner'
    let linkOwner: string | null = null
    if (linking) {
      const session = getCookie(c, SESSION_COOKIE)
      const resolved = session ? resolveSession(db, session, deps.now()) : null
      if (resolved?.user.role !== 'owner') return c.redirect('/', 302)
      if (!sso.ready()) return linkDone(c, 'disabled')
      linkOwner = resolved.user.publicId
    }
    if (!sso.ready()) return fail(c, 'disabled')
    const token = linking ? undefined : c.req.query('invite')
    let invite: string | null = null
    if (token !== undefined) {
      if (!INVITE_TOKEN.test(token)) return fail(c, 'invite_invalid')
      invite = sha256Hex(token)
      if (!liveInvite(db, invite, deps.now())) return fail(c, 'invite_invalid')
    }
    let config: oidc.Configuration
    try {
      config = await sso.configuration()
    } catch {
      return linking ? linkDone(c, 'provider_unreachable') : fail(c, 'provider_unreachable')
    }
    const flow: Flow = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
      redirectUri: callbackUrl(c),
      invite,
      linkOwner,
      expiresAt: deps.now().getTime() + FLOW_TTL_MS,
    }
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: flow.redirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
      code_challenge_method: 'S256',
      state: flow.state,
      nonce: flow.nonce,
    })
    // Lax, not Strict: the provider sends the browser back here from another site.
    setCookie(c, FLOW_COOKIE, sealText(deps.secret, FLOW_PURPOSE, JSON.stringify(flow)), {
      path: '/api/sso',
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttps(c),
      maxAge: FLOW_TTL_MS / 1000,
    })
    return c.redirect(url.href, 302)
  })

  app.get('/callback', async (c) => {
    const sealed = getCookie(c, FLOW_COOKIE)
    deleteCookie(c, FLOW_COOKIE, { path: '/api/sso' })
    const flow = sealed ? readFlow(deps.secret, sealed) : null
    if (!flow || flow.expiresAt <= deps.now().getTime()) return fail(c, 'expired')
    const end = (why: Failure) => (flow.linkOwner ? linkDone(c, why) : fail(c, why))
    if (c.req.query('error')) return end('cancelled')
    if (!sso.ready()) return end('disabled')

    let config: oidc.Configuration
    try {
      config = await sso.configuration()
    } catch {
      return end('provider_unreachable')
    }
    // Rebuilt from the address the flow started with, so a proxy in front can't change it.
    const current = new URL(flow.redirectUri)
    current.search = new URL(c.req.url).search
    let claims: oidc.IDToken | undefined
    try {
      const tokens = await oidc.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      })
      claims = tokens.claims()
    } catch (err) {
      deps.log.warn('Sign-on was refused', { error: String(err) })
      return end('provider_refused')
    }
    if (!claims?.iss || !claims.sub) return end('provider_refused')

    const issuer = claims.iss
    const subject = claims.sub
    const email = typeof claims.email === 'string' ? claims.email.slice(0, 320) : null
    const now = deps.now()

    if (flow.linkOwner) {
      const ownerPublicId = flow.linkOwner
      const linked = db.transaction((tx): Failure | null => {
        const owner = tx.select().from(users).where(and(eq(users.publicId, ownerPublicId), eq(users.role, 'owner'))).get()
        if (!owner) return 'expired'
        const known = tx
          .select()
          .from(userIdentities)
          .where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)))
          .get()
        if (known && known.userId !== owner.id) return 'account_in_use'
        tx.delete(userIdentities).where(eq(userIdentities.userId, owner.id)).run()
        tx.insert(userIdentities).values({ userId: owner.id, issuer, subject, email, createdAt: now, lastUsedAt: now }).run()
        return null
      })
      return linkDone(c, linked ?? 'linked')
    }

    // One transaction: two tabs finishing the same invite can't both bind it.
    const result = db.transaction((tx): { userId: number } | { failure: Failure } => {
      const known = tx
        .select()
        .from(userIdentities)
        .where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)))
        .get()
      if (flow.invite) {
        const found = tx
          .select({ invite: invites, user: users })
          .from(invites)
          .innerJoin(users, eq(users.id, invites.userId))
          .where(and(eq(invites.tokenHash, flow.invite), gt(invites.expiresAt, now)))
          .get()
        if (!found || found.user.role !== 'member') return { failure: 'invite_invalid' }
        if (known && known.userId !== found.user.id) return { failure: 'account_in_use' }
        tx.delete(userIdentities).where(eq(userIdentities.userId, found.user.id)).run()
        tx.insert(userIdentities).values({ userId: found.user.id, issuer, subject, email, createdAt: now, lastUsedAt: now }).run()
        tx.delete(invites).where(eq(invites.id, found.invite.id)).run()
        return { userId: found.user.id }
      }
      if (!known) return { failure: 'not_invited' }
      // The owner's link is for apps; the console keeps the owner on their password.
      const knownUser = tx.select({ role: users.role }).from(users).where(eq(users.id, known.userId)).get()
      if (knownUser?.role !== 'member') return { failure: 'owner_password' }
      tx.update(userIdentities).set({ lastUsedAt: now, ...(email && { email }) }).where(eq(userIdentities.id, known.id)).run()
      return { userId: known.userId }
    })
    if ('failure' in result) return fail(c, result.failure)

    db.update(users).set({ lastActiveAt: now }).where(eq(users.id, result.userId)).run()
    setSessionCookie(c, createSession(db, result.userId, c.req.header('user-agent'), now))
    return c.redirect('/', 302)
  })

  const owner = requireOwner(deps)

  const configView = (c: Context) => {
    const s = sso.settings()
    const here = callbackUrl(c)
    const outside = getSetting(db, 'outsideUrl')
    const outsideCallback = outside ? `${outside.replace(/\/+$/, '')}${SSO_CALLBACK_PATH}` : null
    const ownerIdentity = db
      .select({ email: userIdentities.email })
      .from(userIdentities)
      .innerJoin(users, eq(users.id, userIdentities.userId))
      .where(eq(users.role, 'owner'))
      .get()
    return {
      enabled: s.enabled,
      issuer: s.issuer,
      clientId: s.clientId,
      clientSecretSet: s.clientSecret !== '',
      label: s.label,
      redirectUris: [...new Set([outsideCallback, here].filter((u): u is string => u !== null))],
      haloClientId: getSetting(db, 'haloClientId'),
      /** What the Halo client must be allowed to send people back to: the app's own loopback page. */
      haloRedirectUri: HALO_REDIRECT_URI,
      haloAddress: `${outside ? outside.replace(/\/+$/, '') : publicOrigin(c)}/halo`,
      /** The owner's own provider account, for signing in to apps (email for display only). */
      ownerLink: { linked: ownerIdentity !== undefined, email: ownerIdentity?.email ?? null },
    }
  }

  app.get('/config', owner, (c) => c.json(configView(c)))

  /** Unlinks the owner's provider account; apps signed in with it stop working. */
  app.delete('/link', owner, (c) => {
    db.delete(userIdentities).where(eq(userIdentities.userId, c.get('user').id)).run()
    return c.body(null, 204)
  })

  /** Saving with sign-on on tests the provider first, so a typo can't lock members out unnoticed. */
  app.put('/config', owner, async (c) => {
    const body = await readJson(c, ConfigBody)
    const before = sso.settings()
    const secret = body.clientSecret ?? before.clientSecret
    if (body.enabled) {
      if (!body.issuer || !body.clientId) throw new ApiError(400, 'sso_incomplete', 'Fill in the provider address and client ID first.')
      try {
        await sso.test(body.issuer, body.clientId, secret)
      } catch (err) {
        throw new ApiError(400, 'sso_provider', err instanceof SsoError ? err.message : "Couldn't reach the provider.")
      }
    }
    const issuerChanged = before.issuer !== '' && before.issuer !== body.issuer
    // One connection, so these all run inside the transaction (setSettings nests as a savepoint).
    db.transaction(() => {
      setSettings(db, {
        ssoEnabled: body.enabled,
        ssoIssuer: body.issuer,
        ssoClientId: body.clientId,
        ssoClientSecret: body.clientSecret === undefined ? getSetting(db, 'ssoClientSecret') : sso.sealSecret(body.clientSecret),
        ssoLabel: body.label,
        ...(body.haloClientId !== undefined && { haloClientId: body.haloClientId }),
      })
      // Accounts from another provider can't be matched any more: unlink them.
      if (issuerChanged) db.delete(userIdentities).run()
      if (issuerChanged || !body.enabled) endMemberSessions(db)
    })
    sso.forget()
    return c.json(configView(c))
  })

  return app
}

function readFlow(secret: Buffer, sealed: string): Flow | null {
  const plain = openText(secret, FLOW_PURPOSE, sealed)
  if (!plain) return null
  try {
    const parsed = FlowShape.safeParse(JSON.parse(plain))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
