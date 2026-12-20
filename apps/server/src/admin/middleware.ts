import type { Context, MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { SESSION_COOKIE, SESSION_TTL_MS, resolveSession } from '../auth/sessions.js'
import type { AppDeps, AppEnv } from '../context.js'
import { ApiError } from '../http/errors.js'

/** Only the owner has console access; members use keys in their apps. */
export function requireOwner(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE)
    const resolved = token ? resolveSession(deps.db, token, deps.now()) : null
    if (!resolved || resolved.user.role !== 'owner') {
      if (token) deleteCookie(c, SESSION_COOKIE, { path: '/' })
      throw new ApiError(401, 'signed_out', 'Sign in to continue.')
    }
    c.set('user', resolved.user)
    c.set('sessionId', resolved.sessionId)
    await next()
  }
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
function isHttps(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https'
}

/**
 * Cross-site request guard for the console API. Cookies are SameSite=Strict;
 * on top of that, state-changing requests must be JSON (a cross-site form
 * can't send that without a preflight) and, when the browser says where it
 * came from, must come from this host.
 */
export function sameOriginWrites(): MiddlewareHandler {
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
      if (originHost !== c.req.header('host')) {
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
