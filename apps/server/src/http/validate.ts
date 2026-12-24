import type { Context } from 'hono'
import type { z } from 'zod'
import { ApiError } from './errors.js'

/**
 * Refuses a body not declared as JSON. A page on another site can post anything else without
 * the browser asking this server first, so requests worth forging have to be JSON.
 */
export function requireJson(c: Context): void {
  if (c.req.header('content-type')?.toLowerCase().startsWith('application/json')) return
  throw new ApiError(415, 'json_required', 'Send the request as JSON.')
}

/** Parses the JSON body against `schema`, or throws a 400 the client can show. */
export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new ApiError(400, 'invalid_json', 'The request body must be JSON.')
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const where = first?.path.length ? `${first.path.join('.')}: ` : ''
    throw new ApiError(400, 'invalid_request', `${where}${first?.message ?? 'Invalid request.'}`)
  }
  return parsed.data
}
