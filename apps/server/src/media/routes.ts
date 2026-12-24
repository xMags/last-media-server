import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { canSeeLibrary, keyByPublicId } from '../auth/access.js'
import type { AppDeps } from '../context.js'
import { mediaFiles, subtitles } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { relayedAnswer } from '../links/relayedAnswer.js'
import { openRelayLink } from '../links/relayLinks.js'
import { libraryArea } from './libraryFile.js'
import { serveFile } from './range.js'
import { type SignedKind, verifyLinkToken } from './signing.js'

/**
 * Signed file links: `/media/<kind>/<publicId>/<keyId>.<signature>/<filename>`.
 * The trailing file name is for players that look at extensions; it is ignored.
 * Every request re-checks that the key exists and still sees the library.
 *
 * `/media/x/<sealed target>/<name>` is the same for a linked add-on's videos and
 * subtitles that this server passes on (links/relayLinks.ts).
 */
export function mediaRoutes(deps: AppDeps) {
  const app = new Hono()
  const areaOf = (libraryId: number) => libraryArea(deps.db, deps.env.mediaRoot, libraryId)
  const denied = () => new ApiError(403, 'link_invalid', 'This link is no longer valid.')

  const authorise = (kind: SignedKind, id: string, token: string, libraryId: number) => {
    const keyPublicId = verifyLinkToken(deps.secret, kind, id, token)
    if (!keyPublicId) throw denied()
    const found = keyByPublicId(deps.db, keyPublicId)
    if (!found || !canSeeLibrary(deps.db, found.user, libraryId)) throw denied()
  }

  app.on(['GET', 'HEAD'], '/f/:id/:token/:name', async (c) => {
    const id = c.req.param('id')
    const file = deps.db.select({ path: mediaFiles.path, libraryId: mediaFiles.libraryId, status: mediaFiles.status }).from(mediaFiles).where(eq(mediaFiles.publicId, id)).get()
    // An ignored file is out of every list, and its old links stop too.
    if (!file || file.status === 'ignored') throw denied()
    authorise('f', id, c.req.param('token'), file.libraryId)
    return serveFile(file.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(file.libraryId) })
  })

  app.on(['GET', 'HEAD'], '/s/:id/:token/:name', async (c) => {
    const id = c.req.param('id')
    const sub = deps.db
      .select({ path: subtitles.path, libraryId: mediaFiles.libraryId })
      .from(subtitles)
      .innerJoin(mediaFiles, eq(mediaFiles.id, subtitles.mediaFileId))
      .where(eq(subtitles.publicId, id))
      .get()
    if (!sub) throw denied()
    authorise('s', id, c.req.param('token'), sub.libraryId)
    return serveFile(sub.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(sub.libraryId) }, { 'access-control-allow-origin': '*' })
  })

  app.on(['GET', 'HEAD'], '/x/:target/:name', async (c) => {
    const target = openRelayLink(deps.secret, c.req.param('target'))
    if (!target || !keyByPublicId(deps.db, target.keyPublicId)) throw denied()
    const request = { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), signal: c.req.raw.signal }
    return relayedAnswer(deps.log, deps.links.openRelayed(target, request))
  })

  return app
}
