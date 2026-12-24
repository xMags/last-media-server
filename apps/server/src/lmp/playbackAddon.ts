import { type Context, Hono, type Next } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { keyByPublicId, visibleLibraryIds } from '../auth/access.js'
import { type AccessKeyRow, type UserRow, resolveKey } from '../auth/keys.js'
import { getSetting } from '../config/settings.js'
import { type AppDeps, forwardedTrusted } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { libraryArea } from '../media/libraryFile.js'
import { serveFile } from '../media/range.js'
import { linkToken, verifyLinkToken } from '../media/signing.js'
import { type TrackRow, albumCover, trackById } from '../music/catalog.js'
import { publicOrigin } from '../surfaces/common.js'
import { findCandidates, fullCredit, playsInPlayer } from './addonMatch.js'
import { homeRows } from './addonHome.js'
import { bearerOf } from './common.js'

/**
 * This server as a playback addon for Last Music Player (docs/PLAYBACK_ADDONS.md
 * in that project): the Player finds a song anywhere, asks here whether the
 * person's own library has it, and plays it from here.
 *
 * Only this server's own files are offered. A linked service's song would need
 * a redirect, and the Player never follows one from an addon.
 */

export const PLAYBACK_ADDON_PATH = '/player'

const CONTRACT_VERSION = 1
const MAX_BODY_BYTES = 64 * 1024
const MAX_TEXT_LENGTH = 1000
const MAX_ARTISTS = 50

const Text = z.string().max(MAX_TEXT_LENGTH)
const MatchBody = z.object({
  title: Text.trim().min(1),
  artists: z.array(Text).max(MAX_ARTISTS).default([]),
  album: Text.optional(),
  durationMs: z.number().nonnegative().optional(),
})

interface AddonEnv {
  Variables: {
    key: AccessKeyRow
    user: UserRow
    libIds: number[]
  }
}

export function playbackAddonRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono<AddonEnv>()

  const notFound = () => new ApiError(404, 'not_found', "That isn't on this server.")

  /** The Player sends the key as a header; its audio player can only put it in the address. */
  const requireKey = async (c: Context<AddonEnv>, next: Next) => {
    const presented = bearerOf(c) || c.req.query('access_token') || ''
    const found = resolveKey(db, presented, 'lmp', deps.now())
    if (!found) throw new ApiError(401, 'unauthorized', 'This key is not valid on this server.')

    c.set('key', found.key)
    c.set('user', found.user)
    c.set('libIds', visibleLibraryIds(db, found.user))
    await next()
  }

  const songFor = (c: Context<AddonEnv>, id: string): TrackRow => {
    const song = trackById(db, c.get('libIds'), id)
    if (!song || !playsInPlayer(song)) throw notFound()
    return song
  }

  app.get('/manifest', (c) =>
    c.json({
      name: getSetting(db, 'serverName'),
      contract: CONTRACT_VERSION,
      capabilities: ['match', 'prepare', 'stream', 'home'],
    }),
  )

  // The key comes first: a wrong one is refused before the body's size or content matters.
  app.use('/v1/*', requireKey)
  app.use('/v1/*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: refuseLargeBody }))

  app.post('/v1/match', async (c) => {
    const wanted = await readJson(c, MatchBody)
    const candidates = findCandidates(db, c.get('libIds'), wanted).map(candidateJson)
    return c.json({ candidates })
  })

  /** Files are always ready to play, so there is nothing to do beyond knowing the song. */
  app.post('/v1/prepare/:id', (c) => {
    songFor(c, c.req.param('id'))
    return c.body(null, 204)
  })

  app.on(['GET', 'HEAD'], '/v1/stream/:id', (c) => {
    const song = songFor(c, c.req.param('id'))
    return serveFile(song.path, {
      method: c.req.method,
      range: c.req.header('range'),
      ifRange: c.req.header('if-range'),
      within: libraryArea(db, deps.env.mediaRoot, song.libraryId),
    })
  })

  app.get('/v1/home', (c) => {
    const coversUrl = `${publicOrigin(c, forwardedTrusted(c, deps))}${PLAYBACK_ADDON_PATH}/covers`
    const keyId = c.get('key').publicId

    const artworkUrl = (song: TrackRow) => {
      if (!song.albumHasCover) return undefined
      return `${coversUrl}/${song.albumId}/${linkToken(deps.secret, 'a', song.albumId, keyId)}`
    }

    const rows = homeRows(db, c.get('libIds'), c.get('user').id).map((row) => ({
      ...row,
      songs: row.songs.map((song) => homeSongJson(song, artworkUrl(song))),
    }))
    c.header('cache-control', 'no-store')
    return c.json({ rows })
  })

  /** The Player stores cover links, so they carry a signature tied to the key, not the key. */
  app.on(['GET', 'HEAD'], '/covers/:albumId/:token', async (c) => {
    const albumId = c.req.param('albumId')
    const keyId = verifyLinkToken(deps.secret, 'a', albumId, c.req.param('token'))
    const owner = keyId ? keyByPublicId(db, keyId) : null
    if (!owner) throw new ApiError(403, 'link_invalid', 'This link is no longer valid.')

    const libIds = visibleLibraryIds(db, owner.user)
    const cover = await albumCover(db, libIds, albumId, c.req.method, deps.env.mediaRoot)
    if (!cover) throw notFound()
    return cover
  })

  return app
}

function refuseLargeBody(c: Context) {
  return c.json({ code: 'too_large', message: 'The request is too large.' }, 413)
}

function candidateJson(song: TrackRow) {
  return {
    id: song.id,
    title: song.title,
    artist: fullCredit(song),
    durationMs: song.durationMs ?? undefined,
  }
}

function homeSongJson(song: TrackRow, artworkUrl: string | undefined) {
  return {
    id: song.id,
    title: song.title,
    artists: [song.artistName],
    album: song.albumName,
    durationMs: song.durationMs ?? undefined,
    artworkUrl,
  }
}
