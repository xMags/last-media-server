import { count, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { sealText } from '../auth/crypto.js'
import { newPublicId } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { linkedServices } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { LinkError } from '../links/http.js'
import { LINK_TOKEN_PURPOSE, addonBase } from '../links/service.js'
import { requireOwner } from './middleware.js'

const MAX_LINKS = 20

const Address = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((u) => /^https?:\/\/[^\s/]+/i.test(u), 'Enter an http or https address.')

const CreateBody = z.object({
  url: Address,
  /** Optional: what the owner says it is. Left out, the server works it out. */
  kind: z.enum(['addon', 'provider']).optional(),
  token: z.string().trim().max(1024).optional(),
  name: z.string().trim().min(1).max(64).optional(),
})

const UpdateBody = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
})

type LinkRow = typeof linkedServices.$inferSelect

/**
 * Add-on addresses often carry a personal configuration or key inside the
 * path. The console shows the host and masks long path parts.
 */
export function maskAddress(url: string): string {
  try {
    const u = new URL(url)
    const parts = u.pathname.split('/').map((p) => (p.length >= 20 ? '••••' : p))
    return `${u.protocol}//${u.host}${parts.join('/')}`
  } catch {
    return '••••'
  }
}

function toDto(row: LinkRow) {
  const status = !row.enabled ? 'paused' : row.lastError ? 'error' : row.lastCheckAt ? 'online' : 'unknown'
  return {
    id: row.publicId,
    kind: row.kind,
    name: row.name,
    address: maskAddress(row.kind === 'addon' ? `${row.url}/manifest.json` : row.url),
    hasToken: row.tokenEnc !== null,
    enabled: row.enabled,
    status,
    lastError: row.lastError,
    lastCheckAt: row.lastCheckAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }
}

export function linkRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  const find = (id: string) => {
    const row = db.select().from(linkedServices).where(eq(linkedServices.publicId, id)).get()
    if (!row) throw new ApiError(404, 'not_found', "That linked service doesn't exist.")
    return row
  }

  /** Works out what the address serves: an add-on manifest, or a music provider. */
  const probe = async (body: z.infer<typeof CreateBody>) => {
    const token = body.token || null
    const tryAddon = async () => ({ kind: 'addon' as const, ...(await deps.links.probeAddon(body.url)) })
    const tryProvider = async () => ({ kind: 'provider' as const, ...(await deps.links.probeProvider(body.url, token)), manifest: null })
    if (body.kind === 'addon') return tryAddon()
    if (body.kind === 'provider') return tryProvider()
    if (/\/manifest\.json$/i.test(body.url)) return tryAddon()
    try {
      return await tryProvider()
    } catch (providerErr) {
      try {
        return await tryAddon()
      } catch {
        throw providerErr
      }
    }
  }

  app.get('/', (c) => c.json(db.select().from(linkedServices).orderBy(linkedServices.createdAt).all().map(toDto)))

  app.post('/', async (c) => {
    const body = await readJson(c, CreateBody)
    const total = db.select({ n: count() }).from(linkedServices).get()?.n ?? 0
    if (total >= MAX_LINKS) throw new ApiError(409, 'too_many', `A server can link up to ${MAX_LINKS} services.`)
    let found: Awaited<ReturnType<typeof probe>>
    try {
      found = await probe(body)
    } catch (err) {
      if (err instanceof LinkError) throw new ApiError(422, 'link_failed', err.message)
      throw err
    }
    const name = body.name ?? (found.kind === 'addon' ? found.manifest.name : found.name)
    try {
      const row = db
        .insert(linkedServices)
        .values({
          publicId: newPublicId(),
          kind: found.kind,
          name: name.slice(0, 64),
          url: found.kind === 'addon' ? addonBase(found.base) : found.base,
          // Add-ons carry any key in their address; only providers keep a separate one.
          tokenEnc: found.kind === 'provider' && body.token ? sealText(deps.secret, LINK_TOKEN_PURPOSE, body.token) : null,
          manifest: found.manifest ? JSON.stringify(found.manifest) : null,
          enabled: true,
          lastCheckAt: deps.now(),
          lastError: null,
          createdAt: deps.now(),
        })
        .returning()
        .get()
      return c.json(toDto(row), 201)
    } catch (err) {
      // The unique index settles two owners adding the same address at once.
      if (String((err as Error).message).includes('UNIQUE')) throw new ApiError(409, 'exists', 'That service is already linked.')
      throw err
    }
  })

  app.patch('/:id', async (c) => {
    const body = await readJson(c, UpdateBody)
    const row = find(c.req.param('id'))
    const changes: Partial<LinkRow> = {}
    if (body.name !== undefined) changes.name = body.name
    if (body.enabled !== undefined) changes.enabled = body.enabled
    if (!Object.keys(changes).length) return c.json(toDto(row))
    const updated = db.update(linkedServices).set(changes).where(eq(linkedServices.id, row.id)).returning().get()
    return c.json(toDto(updated))
  })

  /** Asks the service again and records whether it answered; for add-ons the stored manifest is refreshed. */
  app.post('/:id/test', async (c) => {
    const row = find(c.req.param('id'))
    let lastError: string | null = null
    let manifest = row.manifest
    try {
      if (row.kind === 'addon') manifest = JSON.stringify((await deps.links.probeAddon(row.url)).manifest)
      else await deps.links.probeProvider(row.url, deps.links.token(row))
    } catch (err) {
      lastError = err instanceof LinkError ? err.message : 'The service could not be read.'
    }
    const updated = db.update(linkedServices).set({ lastError, manifest, lastCheckAt: deps.now() }).where(eq(linkedServices.id, row.id)).returning().get()
    return c.json(toDto(updated))
  })

  app.delete('/:id', (c) => {
    const res = db.delete(linkedServices).where(eq(linkedServices.publicId, c.req.param('id'))).run()
    if (res.changes === 0) throw new ApiError(404, 'not_found', "That linked service doesn't exist.")
    return c.body(null, 204)
  })

  return app
}
