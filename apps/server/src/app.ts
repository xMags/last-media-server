import type { IncomingMessage, ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { getPath } from 'hono/utils/url'
import { attentionRoutes, metadataRoutes } from './admin/attention.js'
import { authRoutes } from './admin/auth.js'
import { browseRoutes, libraryRoutes } from './admin/libraries.js'
import { overviewRoutes } from './admin/overview.js'
import { outsideRoutes } from './admin/outside.js'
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
import { inviteRoutes } from './admin/invites.js'
import { haloRoutes } from './halo/routes.js'
import { accountRoutes } from './lmp/account.js'
import { catalogRoutes } from './lmp/catalog.js'
import { PLAYBACK_ADDON_PATH, playbackAddonRoutes } from './lmp/playbackAddon.js'
import { playerSignInRoutes } from './lmp/signInKey.js'
import { userRoutes } from './admin/users.js'
import type { AppDeps, AppEnv } from './context.js'
import { OIDC_PATH } from './oidc/service.js'
import { ApiError, handleError } from './http/errors.js'
import { CHECK_NONCE, CHECK_PATH, checkProof } from './outside/check.js'
import { consoleHandler } from './http/static.js'
import { VERSION } from './version.js'

/** Last Music Player's address on this server, beside Halo's /halo. */
const MUSIC_PATH = '/music'

/**
 * Everything under /v1 also answers under /music/v1. The prefix comes off before routing, so
 * both addresses go through the same limits, headers and sign-in checks.
 */
function routedPath(request: Request): string {
  const pathname = getPath(request)
  return pathname.startsWith(`${MUSIC_PATH}/v1/`) ? pathname.slice(MUSIC_PATH.length) : pathname
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>({ getPath: routedPath })

  // Add-on and media addresses carry keys in their path, so never leak them in Referer.
  app.use('*', secureHeaders({ referrerPolicy: 'no-referrer', crossOriginResourcePolicy: false }))
  // What apps fetch (media, artwork, covers, JSON) is never a page: should anything served here be
  // opened in a browser, it gets no scripts and no access to this origin.
  for (const prefix of ['/media/*', '/addon/*', '/v1/*', '/rest/*', `${PLAYBACK_ADDON_PATH}/*`]) {
    app.use(prefix, async (c, next) => {
      await next()
      c.res.headers.set('content-security-policy', "default-src 'none'; sandbox")
    })
  }

  app.get('/health', (c) => c.json({ ok: true, version: VERSION }))

  // Answers the outside-access check: proves to this server that an address leads back to it.
  app.get(`${CHECK_PATH}:nonce`, (c) => {
    const nonce = c.req.param('nonce')
    if (!CHECK_NONCE.test(nonce)) throw new ApiError(404, 'not_found', 'No such endpoint.')
    c.header('cache-control', 'no-store')
    c.header('x-lms-check', '1')
    return c.json({ proof: checkProof(deps.secret, nonce) })
  })

  const api = new Hono<AppEnv>()
  api.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ code: 'too_large', message: 'The request is too large.' }, 413) }))
  api.use('*', sameOriginWrites(deps))
  api.route('/setup', setupRoutes(deps))
  api.route('/auth', authRoutes(deps))
  api.route('/invite', inviteRoutes(deps))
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
  api.route('/outside', outsideRoutes(deps))
  api.notFound(() => {
    throw new ApiError(404, 'not_found', 'No such endpoint.')
  })
  app.route('/api', api)
  app.route('/media', mediaRoutes(deps))
  app.route('/addon', addonRoutes(deps))
  // Bodies are capped before anything reads them, so these come before the routes they guard
  // (a route that answers ends the chain; middleware added after it never runs). Subsonic form
  // posts are small; the Player's library calls carry whole playlists (up to 5000 songs), the
  // rest of /v1 only small requests; Halo's library and watch history syncs are larger.
  const tooLarge = (c: Context) => c.json({ code: 'too_large', message: 'The request is too large.' }, 413)
  const v1Small = bodyLimit({ maxSize: 256 * 1024, onError: tooLarge })
  const v1Music = bodyLimit({ maxSize: 4 * 1024 * 1024, onError: tooLarge })
  app.use('/v1/*', (c, next) => (c.req.path.startsWith('/v1/music/') ? v1Music(c, next) : v1Small(c, next)))
  app.use('/rest/*', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }))
  app.use('/halo/*', bodyLimit({ maxSize: 8 * 1024 * 1024, onError: tooLarge }))
  app.route('/v1/sign-in', playerSignInRoutes(deps))
  // Before the Provider API: its signed stream links share /v1/stream/ and pass the rest on.
  app.route('/v1', accountRoutes(deps))
  app.route('/v1', catalogRoutes(deps))
  app.route('/v1', providerRoutes(deps))
  app.route('/rest', subsonicRoutes(deps))
  app.route('/halo', haloRoutes(deps))
  // Caps its own bodies: its contract has the key checked before anything else.
  app.route(PLAYBACK_ADDON_PATH, playbackAddonRoutes(deps))

  // The admin console: every other GET is one of its pages or files.
  const serveConsole = deps.webDir ? consoleHandler(deps.webDir) : null
  app.on(['GET', 'HEAD'], '*', (c) => {
    const p = c.req.path
    if (p === '/api' || /^\/(api|media|addon|v1|rest)\//.test(p) || /^\/(halo|player|oidc|outside-check)(\/|$)/.test(p)) throw new ApiError(404, 'not_found', 'No such endpoint.')
    if (!serveConsole) return c.text('The admin console is not built. Run pnpm build.', 404)
    return serveConsole(c)
  })

  app.onError((err, c) => handleError(err, c, deps.log))
  return app
}

/**
 * The whole server as a Node request listener: the sign-in service (a Koa
 * application inside the oidc-provider library) gets /oidc, everything else
 * goes to the Hono app.
 */
export function createRequestListener(deps: AppDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const hono = getRequestListener(createApp(deps).fetch)
  return (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/'
    if (pathname === OIDC_PATH || pathname.startsWith(`${OIDC_PATH}/`)) {
      void deps.oidc.handle(req, res)
      return
    }
    void hono(req, res)
  }
}
