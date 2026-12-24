import { count, eq, max } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { sealText } from '../auth/crypto.js'
import { newPublicId } from '../auth/tokens.js'
import type { AppDeps, AppEnv } from '../context.js'
import { linkedServices } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { LinkError } from '../links/http.js'
import { AddonManifest, LINK_TOKEN_PURPOSE, addonBase } from '../links/service.js'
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
  hideCatalogs: z.boolean().optional(),
  relayed: z.boolean().optional(),
  /** A new address for the same service, e.g. after changing an add-on's settings. Checked before it's saved. */
  url: Address.optional(),
  /** A provider's new key; '' removes it. */
  token: z.string().trim().max(1024).optional(),
  /** A logo address of the owner's choosing; '' goes back to the service's own. */
  logo: z.union([z.literal(''), z.string().trim().max(2048).refine(isImageAddress, 'Use an http or https address.')]).optional(),
})

function isImageAddress(value: string): boolean {
  try {
    const u = new URL(value)
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password
  } catch {
    return false
  }
}

const OrderBody = z.object({ ids: z.array(z.string().min(1).max(64)).max(100) })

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

/** What the console shows of an add-on's manifest: what it is and what it offers. */
function addonFacts(row: LinkRow) {
  if (row.kind !== 'addon' || !row.manifest) return null
  let m: AddonManifest
  try {
    m = AddonManifest.parse(JSON.parse(row.manifest))
  } catch {
    return null
  }
  return {
    version: m.version ?? null,
    description: m.description ?? null,
    logo: m.logo ?? null,
    types: m.types,
    resources: [...new Set(m.resources.map((r) => (typeof r === 'string' ? r : r.name)))],
    catalogs: m.catalogs.map((c) => ({ type: c.type, name: c.name ?? c.id })),
    configurable: m.behaviorHints?.configurable === true || m.behaviorHints?.configurationRequired === true,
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
    position: row.position,
    hideCatalogs: row.hideCatalogs,
    relayed: row.relayed,
    /** What to show: the owner's choice, else the add-on's own. */
    logo: row.logoUrl ?? addonFacts(row)?.logo ?? null,
    customLogo: row.logoUrl !== null,
    addon: addonFacts(row),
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

  const all = () => db.select().from(linkedServices).orderBy(linkedServices.kind, linkedServices.position, linkedServices.createdAt, linkedServices.id).all()

  app.get('/', (c) => c.json(all().map(toDto)))

  /**
   * One service, for its own page. An add-on with a settings page also gets
   * that page's address: it carries the add-on's personal configuration, so
   * it's only here, never in the list.
   */
  app.get('/:id', (c) => {
    const row = find(c.req.param('id'))
    const dto = toDto(row)
    return c.json({ ...dto, configureUrl: dto.addon?.configurable ? `${row.url}/configure` : null })
  })

  /**
   * The owner's order for one kind of service: every id of that kind, once, in
   * the new order. Anything else is refused, so a stale page can't drop or
   * duplicate a service.
   */
  app.put('/order', async (c) => {
    const body = await readJson(c, OrderBody)
    const reordered = db.transaction((tx) => {
      const first = body.ids[0] ? tx.select().from(linkedServices).where(eq(linkedServices.publicId, body.ids[0])).get() : undefined
      if (!first) return false
      const ofKind = tx.select({ id: linkedServices.id, publicId: linkedServices.publicId }).from(linkedServices).where(eq(linkedServices.kind, first.kind)).all()
      const known = new Map(ofKind.map((r) => [r.publicId, r.id]))
      if (body.ids.length !== known.size || new Set(body.ids).size !== body.ids.length || body.ids.some((id) => !known.has(id))) return false
      body.ids.forEach((publicId, position) => {
        tx.update(linkedServices).set({ position }).where(eq(linkedServices.id, known.get(publicId)!)).run()
      })
      return true
    })
    if (!reordered) throw new ApiError(409, 'order_changed', 'The list changed in the meantime. Reload and try again.')
    return c.json(all().map(toDto))
  })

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
    // New services go last in their kind.
    const last = db.select({ n: max(linkedServices.position) }).from(linkedServices).where(eq(linkedServices.kind, found.kind)).get()?.n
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
          onHomeNetwork: found.onHomeNetwork,
          position: last === null || last === undefined ? 0 : last + 1,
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
    if (body.logo !== undefined) changes.logoUrl = body.logo || null
    if (body.hideCatalogs !== undefined) {
      if (row.kind !== 'addon') throw new ApiError(400, 'not_an_addon', 'Only video add-ons have catalogues.')
      changes.hideCatalogs = body.hideCatalogs
    }
    if (body.relayed !== undefined) {
      if (row.kind !== 'addon') throw new ApiError(400, 'not_an_addon', 'Linked music always plays through this server.')
      changes.relayed = body.relayed
    }
    if (body.token !== undefined) {
      if (row.kind !== 'provider') throw new ApiError(400, 'not_a_provider', "An add-on's key is part of its address. Change the address instead.")
      changes.tokenEnc = body.token ? sealText(deps.secret, LINK_TOKEN_PURPOSE, body.token) : null
    }
    // A new address, or a new key, is checked before it's saved: it must still be the same kind of service and answer.
    if (body.url !== undefined || body.token !== undefined) {
      const url = body.url ?? row.url
      // An address the owner typed may be somewhere else now; a new key doesn't move the service.
      const link = body.url === undefined ? row : undefined
      try {
        if (row.kind === 'addon') {
          const { base, manifest, onHomeNetwork } = await deps.links.probeAddon(url, link)
          changes.url = addonBase(base)
          changes.manifest = JSON.stringify(manifest)
          changes.onHomeNetwork = onHomeNetwork
        } else {
          const token = body.token !== undefined ? body.token || null : deps.links.token(row)
          const { base, onHomeNetwork } = await deps.links.probeProvider(url, token, link)
          changes.url = base
          changes.onHomeNetwork = onHomeNetwork
        }
      } catch (err) {
        if (err instanceof LinkError) throw new ApiError(422, 'link_failed', err.message)
        throw err
      }
      changes.lastError = null
      changes.lastCheckAt = deps.now()
    }
    if (!Object.keys(changes).length) return c.json(toDto(row))
    try {
      const updated = db.update(linkedServices).set(changes).where(eq(linkedServices.id, row.id)).returning().get()
      return c.json(toDto(updated))
    } catch (err) {
      if (String((err as Error).message).includes('UNIQUE')) throw new ApiError(409, 'exists', 'That address is already linked.')
      throw err
    }
  })

  /** Asks the service again and records whether it answered; for add-ons the stored manifest is refreshed. */
  app.post('/:id/test', async (c) => {
    const row = find(c.req.param('id'))
    let lastError: string | null = null
    let manifest = row.manifest
    try {
      if (row.kind === 'addon') manifest = JSON.stringify((await deps.links.probeAddon(row.url, row)).manifest)
      else await deps.links.probeProvider(row.url, deps.links.token(row), row)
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
