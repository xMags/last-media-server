import { Hono } from 'hono'
import { z } from 'zod'
import { SETTINGS, SSO_SETTING_KEYS, type SettingKey, getAllSettings, setSettings } from '../config/settings.js'
import type { AppDeps, AppEnv } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { requireOwner } from './middleware.js'

const Body = z.record(z.string(), z.unknown())

export function settingsRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))

  /**
   * The TMDB key is never sent back; the console only learns whether one is set.
   * Sign-on settings have their own route (/api/sso/config) and are left out here.
   */
  const view = () => {
    const { tmdbKey, ssoEnabled: _e, ssoIssuer: _i, ssoClientId: _c, ssoClientSecret: _s, ssoLabel: _l, ...rest } = getAllSettings(deps.db)
    return { ...rest, tmdbKeySet: tmdbKey.length > 0, port: deps.env.port, mediaRoot: deps.env.mediaRoot }
  }

  app.get('/', (c) => c.json(view()))

  app.patch('/', async (c) => {
    const body = await readJson(c, Body)
    const ssoKeys: readonly string[] = SSO_SETTING_KEYS
    const unknown = Object.keys(body).filter((k) => !(k in SETTINGS) || ssoKeys.includes(k))
    if (unknown.length) throw new ApiError(400, 'unknown_setting', `Unknown setting: ${unknown.join(', ')}`)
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

  return app
}
