import type { Context, MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { SESSION_COOKIE, SESSION_TTL_MS, resolveSession } from '../auth/sessions.js'
import { type AppDeps, type AppEnv, forwardedTrusted } from '../context.js'
import { ApiError } from '../http/errors.js'

/**
 * Anyone signed in to the console: the owner, or a member who came in through
 * single sign-on. Members reach only their own page (admin/me.ts).
 */
export function requireSession(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE)
    const resolved = token ? resolveSession(deps.db, token, deps.now()) : null
    if (!resolved) {
      if (token) deleteCookie(c, SESSION_COOKIE, { path: '/' })
      throw new ApiError(401, 'signed_out', 'Sign in to continue.')
    }
    c.set('user', resolved.user)
    c.set('sessionId', resolved.sessionId)
    await next()
  }
}

/** The owner only. A signed-in member gets 403, not 401, so the console doesn't treat it as signed out. */
export function requireOwner(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const session = requireSession(deps)
  return (c, next) =>
    session(c, async () => {
      if (c.get('user').role !== 'owner') throw new ApiError(403, 'owner_only', 'Only the owner can do that.')
      await next()
    })
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Strict',
    secure: isHttps(c),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
}

/**
 * Trusting X-Forwarded-Proto here only decides whether the cookie gets the
 * Secure flag; a forged header can't widen access, at worst it breaks that
 * client's own sign-in.
 */
export function isHttps(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https'
}

/**
 * Cross-site request guard for the console API. Cookies are SameSite=Strict;
 * on top of that, state-changing requests must be JSON (a cross-site form
 * can't send that without a preflight) and, when the browser says where it
 * came from, must come from this host.
 */
export function sameOriginWrites(deps: Pick<AppDeps, 'db'>): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next()
    const origin = c.req.header('origin')
    if (origin) {
      let originHost: string
      try {
        originHost = new URL(origin).host
      } catch {
        throw new ApiError(403, 'bad_origin', 'This request came from another site.')
      }
      // Behind the owner's proxy the browser's host arrives as X-Forwarded-Host, as some proxies rewrite Host.
      const forwarded = forwardedTrusted(c, deps) ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined
      if (originHost !== c.req.header('host') && originHost !== forwarded) {
        throw new ApiError(403, 'bad_origin', 'This request came from another site.')
      }
    }
    const hasBody = method !== 'DELETE'
    if (hasBody && !c.req.header('content-type')?.toLowerCase().startsWith('application/json')) {
      throw new ApiError(415, 'json_required', 'Send the request as JSON.')
    }
    await next()
  }
}
