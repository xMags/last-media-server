import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Logger } from '../log.js'

/** An error whose code and message are safe to show the client. */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * A request path fit for the log: access keys (/addon/<key>), signed media links and invite
 * tokens travel in paths, so long token-like segments and add-on keys are blanked.
 */
export function redactPath(p: string): string {
  return p
    .split('/')
    .map((seg, i, all) => (all[i - 1] === 'addon' || /^[A-Za-z0-9_.~%-]{24,}$/.test(seg) ? '…' : seg))
    .join('/')
}

/** Every error leaves as `{ code, message }`; unexpected ones are logged and kept vague. */
export function handleError(err: Error, c: Context, log: Logger): Response {
  if (err instanceof ApiError) {
    for (const [k, v] of Object.entries(err.headers)) c.header(k, v)
    return c.json({ code: err.code, message: err.message }, err.status)
  }
  log.error('Unhandled error', { path: redactPath(c.req.path), error: err.stack ?? err.message })
  return c.json({ code: 'internal', message: 'Something went wrong on the server.' }, 500)
}
