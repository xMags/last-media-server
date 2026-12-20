import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { attentionRoutes, metadataRoutes } from './admin/attention.js'
import { authRoutes } from './admin/auth.js'
import { browseRoutes, libraryRoutes } from './admin/libraries.js'
import { overviewRoutes } from './admin/overview.js'
import { settingsRoutes } from './admin/settings.js'
import { mediaRoutes } from './media/routes.js'
import { addonRoutes } from './surfaces/addon.js'
import { linkRoutes } from './admin/links.js'
import { providerRoutes } from './surfaces/provider.js'
import { subsonicRoutes } from './surfaces/subsonic.js'
import { keyRoutes } from './admin/keys.js'
import { sameOriginWrites } from './admin/middleware.js'
import { setupRoutes } from './admin/setup.js'
import { meRoutes } from './admin/me.js'
import { ssoRoutes } from './admin/sso.js'
import { haloRoutes } from './halo/routes.js'
import { userRoutes } from './admin/users.js'
import type { AppDeps, AppEnv } from './context.js'
import { ApiError, handleError } from './http/errors.js'
import { consoleHandler } from './http/static.js'
import { VERSION } from './version.js'

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>()

  // Add-on and media addresses carry keys in their path, so never leak them in Referer.
  app.use('*', secureHeaders({ referrerPolicy: 'no-referrer', crossOriginResourcePolicy: false }))

  app.get('/health', (c) => c.json({ ok: true, version: VERSION }))

  const api = new Hono<AppEnv>()
  api.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ code: 'too_large', message: 'The request is too large.' }, 413) }))
  api.use('*', sameOriginWrites())
  api.route('/setup', setupRoutes(deps))
  api.route('/auth', authRoutes(deps))
  api.route('/sso', ssoRoutes(deps))
  api.route('/me', meRoutes(deps))
  api.route('/users', userRoutes(deps))
  api.route('/keys', keyRoutes(deps))
  api.route('/libraries', libraryRoutes(deps))
  api.route('/browse', browseRoutes(deps))
  api.route('/attention', attentionRoutes(deps))
  api.route('/metadata', metadataRoutes(deps))
  api.route('/overview', overviewRoutes(deps))
  api.route('/settings', settingsRoutes(deps))
  api.route('/links', linkRoutes(deps))
  api.notFound(() => {
    throw new ApiError(404, 'not_found', 'No such endpoint.')
  })
  app.route('/api', api)
  app.route('/media', mediaRoutes(deps))
  app.route('/addon', addonRoutes(deps))
  app.route('/v1', providerRoutes(deps))
  app.route('/rest', subsonicRoutes(deps))
  app.route('/halo', haloRoutes(deps))

  // The admin console: every other GET is one of its pages or files.
  const serveConsole = deps.webDir ? consoleHandler(deps.webDir) : null
  app.on(['GET', 'HEAD'], '*', (c) => {
    const p = c.req.path
    if (p === '/api' || /^\/(api|media|addon|v1|rest)\//.test(p) || /^\/halo(\/|$)/.test(p)) throw new ApiError(404, 'not_found', 'No such endpoint.')
    if (!serveConsole) return c.text('The admin console is not built. Run pnpm build.', 404)
    return serveConsole(c)
  })

  app.onError((err, c) => handleError(err, c, deps.log))
  return app
}
