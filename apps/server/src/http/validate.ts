import type { Context } from 'hono'
import type { z } from 'zod'
import { ApiError } from './errors.js'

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
