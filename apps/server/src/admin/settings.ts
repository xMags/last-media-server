import { Hono } from 'hono'
import { z } from 'zod'
import { SETTINGS, type SettingKey, getAllSettings, setSettings } from '../config/settings.js'
import type { AppDeps, AppEnv } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { TmdbKeyError } from '../metadata/tmdbKey.js'
import { requireOwner } from './middleware.js'

const Body = z.record(z.string(), z.unknown())
const TmdbKeyBody = z.object({ key: z.string().min(1).max(4096) })

/** Set only through the Outside page (admin/outside.ts), which checks an address works before keeping it. */
const OUTSIDE_ONLY = new Set<string>(['outsideMode', 'outsideUrl'])

export function settingsRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  /** The TMDB key is never sent back; the console only learns whether one is set and works. */
  const view = () => ({
    ...getAllSettings(deps.db),
    tmdbKey: deps.tmdb.status(),
    port: deps.env.port,
    mediaRoot: deps.env.mediaRoot,
  })

  app.get('/', (c) => c.json(view()))

  app.patch('/', async (c) => {
    const body = await readJson(c, Body)
    const unknown = Object.keys(body).filter((k) => !Object.hasOwn(SETTINGS, k))
    if (unknown.length) throw new ApiError(400, 'unknown_setting', `Unknown setting: ${unknown.join(', ')}`)
    if (Object.keys(body).some((k) => OUTSIDE_ONLY.has(k))) throw new ApiError(400, 'outside_setting', 'Change how the server is reached on the Outside access page.')
    try {
      setSettings(deps.db, body as Partial<Record<SettingKey, unknown>>)
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new ApiError(400, 'invalid_request', err.issues[0]?.message ?? 'Invalid setting.')
      }
      throw err
    }
    deps.onConfigChanged()
    return c.json(view())
  })

  app.put('/tmdb-key', async (c) => {
    const { key } = await readJson(c, TmdbKeyBody)
    try {
      await deps.tmdb.save(key)
    } catch (err) {
      if (err instanceof TmdbKeyError) throw new ApiError(400, 'tmdb_key', err.message)
      throw err
    }
    return c.json(view())
  })

  app.delete('/tmdb-key', (c) => {
    deps.tmdb.remove()
    return c.json(view())
  })

  return app
}
