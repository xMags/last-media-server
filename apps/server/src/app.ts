import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { authRoutes } from './admin/auth.js'
import { keyRoutes } from './admin/keys.js'
import { sameOriginWrites } from './admin/middleware.js'
import { setupRoutes } from './admin/setup.js'
import { userRoutes } from './admin/users.js'
import type { AppDeps, AppEnv } from './context.js'
import { ApiError, handleError } from './http/errors.js'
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
  api.route('/users', userRoutes(deps))
  api.route('/keys', keyRoutes(deps))
  api.notFound(() => {
    throw new ApiError(404, 'not_found', 'No such endpoint.')
  })
  app.route('/api', api)

  app.onError((err, c) => handleError(err, c, deps.log))
  return app
}
