import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { type Context, Hono, type Next } from 'hono'
import { z } from 'zod'
import { keyByPublicId, visibleLibraryIds } from '../auth/access.js'
import { resolveKey } from '../auth/keys.js'
import { newPublicId } from '../auth/tokens.js'
import { getSetting } from '../config/settings.js'
import { type AppDeps, clientIp, forwardedTrusted } from '../context.js'
import { accessKeys, lmpLikes, lmpPlaylistTracks, lmpPlaylists, lmpPlays, lmpPreferences } from '../db/schema.js'
import { ApiError } from '../http/errors.js'
import { readJson, requireJson } from '../http/validate.js'
import { libraryArea } from '../media/libraryFile.js'
import { serveFile } from '../media/range.js'
import { type TrackRow, albumCover, allTracks, lyricsOf, randomTracks, searchTracks, trackById, tracksOfArtist } from '../music/catalog.js'
import { audioFormat } from '../music/audioFormat.js'
import { LMP_CLIENT_ID } from '../oidc/service.js'
import { parseSourceUrl } from '../surfaces/provider.js'
import { publicOrigin, serverId } from '../surfaces/common.js'
import { COVER_PREFIX, accountAuth, accountShapes, bearerOf } from './common.js'
import { isPlayerSignInKey, makePlayerKey } from './signInKey.js'
import { STREAM_LINK_TTL_MS, streamToken, verifyStreamToken } from './streamLinks.js'

/**
 * Last Music Player's account API, for a person who signs in to the Player
 * with this server (the Player's "Sign in with your own server"). The Player
 * then keeps its library here: every song the person may see, with their
 * likes, plays, playlists and preferences. The Player learns what this
 * server offers from GET /v1/server.
 *
 * Signing in goes through the built-in sign-in service (oidc/) and
 * /v1/sign-in/key, or with a name and password at /v1/auth/password. Either
 * way the Player ends up with its own access key, sent as the bearer on
 * every call here; signing out deletes it.
 *
 * Songs are named by their public id. Cover links are `/v1/music/art/album_<album id>`
 * (the Player wants 22 characters there); stream links are signed
 * (streamLinks.ts) because the Player plays them with no credential.
 */

const ID = /^[0-9A-Za-z]{16}$/
const HISTORY_LIMIT_MAX = 1000
/** Plays kept per person, years of constant listening. Past it, the oldest go. */
const MAX_PLAYS = 250_000
const MAX_PLAYLIST_TRACKS = 5000
const MAX_PLAYLISTS = 1000
const MAX_PREFERENCES_BYTES = 16 * 1024

/** A song as the Player sends it: its id, or failing that its link, names it. */
const TrackRef = z.object({ id: z.string().max(256).optional(), sourceUrl: z.string().max(2048).optional() }).passthrough()
const TrackBody = z.object({ track: TrackRef })
const PasswordBody = z.object({ name: z.string().min(1).max(200), password: z.string().min(1).max(1024) })
const HistoryBody = z.object({
  events: z
    .array(
      z.object({
        eventId: z.string().min(1).max(128),
        track: TrackRef,
        playedAt: z.union([z.string().max(64), z.number()]),
        positionSec: z.number().finite().min(0).max(1e7).optional(),
      }),
    )
    .max(500),
})
const PlaylistCreate = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  sourceUrl: z.string().max(2048).optional(),
  tracks: z.array(TrackRef).max(MAX_PLAYLIST_TRACKS).optional(),
})
const PlaylistUpdate = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  tracks: z.array(TrackRef).max(MAX_PLAYLIST_TRACKS).optional(),
})
const ResolveBody = z.object({ url: z.string().min(1).max(2048), quality: z.string().max(16).optional() })

export function accountRoutes(deps: AppDeps) {
  const { db } = deps
  const sid = serverId(deps.secret)
  const app = new Hono()

  const auth = (c: Context) => accountAuth(deps, c)

  const notFound = () => new ApiError(404, 'not_found', "That isn't on this server.")
  /** Where a song's files may really be: in its own library's folders. */
  const areaOf = (song: Pick<TrackRow, 'libraryId'>) => libraryArea(db, deps.env.mediaRoot, song.libraryId)
  const now = () => deps.now().getTime()
  const iso = (ms: number) => new Date(ms).toISOString()

  const { trackJson } = accountShapes(sid)

  /** Which of our songs the Player means: by id, then by link. */
  const trackIdOf = (ref: z.infer<typeof TrackRef>): string | null => {
    if (ref.id && ID.test(ref.id)) return ref.id
    const parsed = parseSourceUrl(sid, ref.sourceUrl)
    return parsed?.kind === 'track' ? parsed.id : null
  }

  const visibleTrack = (libIds: number[], ref: z.infer<typeof TrackRef>) => {
    const id = trackIdOf(ref)
    return id ? trackById(db, libIds, id) : undefined
  }

  /** "When" as the Player sends it: an ISO time or milliseconds. Unreadable or future times become now. */
  const playedAtMs = (value: string | number) => {
    const ms = typeof value === 'number' ? value : Date.parse(value)
    return Number.isFinite(ms) && ms > 0 && ms <= now() + 60_000 ? Math.floor(ms) : now()
  }

  // ---- What this server offers ------------------------------------------------

  app.get('/server', (c) => {
    c.header('cache-control', 'no-store')
    return c.json({
      name: getSetting(db, 'serverName'),
      signIn: {
        browser: { authorizePath: '/oidc/auth', tokenPath: '/oidc/token', clientId: LMP_CLIENT_ID, sessionPath: '/v1/sign-in/key' },
        password: true,
      },
      features: ['catalog', 'search', 'lyrics', 'related'],
    })
  })

  // ---- Signing in and out ---------------------------------------------------------

  app.post('/auth/password', async (c) => {
    // Or a web page the person opens could use up their sign-in attempts.
    requireJson(c)
    const body = await readJson(c, PasswordBody)
    const checked = await deps.passwordSignIn.check(body.name, body.password, clientIp(c, deps))
    if (!checked.ok) {
      if (checked.retryAfter > 0) throw new ApiError(429, 'too_many_attempts', 'Too many sign-ins. Try again later.', { 'Retry-After': String(checked.retryAfter) })
      throw new ApiError(401, 'wrong_password', "That name and password don't match.")
    }
    // No await between this check and the key: a password changed during the slow check can't be outlived.
    if (!deps.passwordSignIn.stillCurrent(checked.user)) throw new ApiError(401, 'wrong_password', "That name and password don't match.")
    const key = db.transaction((tx) => makePlayerKey(tx, checked.user.id, deps.now()))
    deps.log.info('Last Music Player signed in', { user: checked.user.name })
    c.header('cache-control', 'no-store')
    return c.json({ access_token: key, token_type: 'Bearer' }, 201)
  })

  app.get('/auth/me', (c) => {
    const { user } = auth(c)
    return c.json({ user: { id: user.publicId, displayName: user.name, username: user.name } })
  })

  /** Signing out deletes the key the Player signed in with; a key made in the console stays. */
  app.post('/auth/logout', (c) => {
    const found = resolveKey(db, bearerOf(c), 'lmp', deps.now())
    if (found && isPlayerSignInKey(found.key)) db.delete(accessKeys).where(eq(accessKeys.id, found.key.id)).run()
    return c.json({ ok: true })
  })

  // ---- The library ------------------------------------------------------------------

  app.get('/music/library', (c) => {
    const { user, libIds } = auth(c)
    const historyLimit = Math.min(HISTORY_LIMIT_MAX, Math.max(0, Number.parseInt(c.req.query('historyLimit') ?? '300', 10) || 0))
    const songs = allTracks(db, libIds)
    const byId = new Map(songs.map((t) => [t.id, t]))
    const likes = new Map(db.select().from(lmpLikes).where(eq(lmpLikes.userId, user.id)).all().map((l) => [l.trackId, l.likedAt]))
    const stats = new Map(
      db
        .select({
          trackId: lmpPlays.trackId,
          playCount: sql<number>`count(*)`,
          firstPlayedAt: sql<number>`min(${lmpPlays.playedAt})`,
          lastPlayedAt: sql<number>`max(${lmpPlays.playedAt})`,
        })
        .from(lmpPlays)
        .where(eq(lmpPlays.userId, user.id))
        .groupBy(lmpPlays.trackId)
        .all()
        .map((s) => [s.trackId, s]),
    )
    const tracks = songs.map((t) => {
      const s = stats.get(t.id)
      const likedAt = likes.get(t.id)
      return {
        ...trackJson(t),
        addedAt: iso(t.addedAt.getTime()),
        liked: likedAt !== undefined,
        ...(s ? { playCount: s.playCount, firstPlayedAt: iso(s.firstPlayedAt), lastPlayedAt: iso(s.lastPlayedAt) } : {}),
      }
    })
    const liked = [...likes]
      .filter(([id]) => byId.has(id))
      .sort((a, b) => b[1] - a[1])
      .map(([id, at]) => ({ ...trackJson(byId.get(id)!), addedAt: iso(at), liked: true }))
    const history = historyLimit
      ? db
          .select()
          .from(lmpPlays)
          .where(eq(lmpPlays.userId, user.id))
          .orderBy(desc(lmpPlays.playedAt))
          .limit(historyLimit)
          .all()
          .filter((p) => byId.has(p.trackId))
          .map((p) => ({ ...trackJson(byId.get(p.trackId)!), playedAt: iso(p.playedAt), lastPositionSec: p.positionSec }))
      : []
    const lists = db.select().from(lmpPlaylists).where(eq(lmpPlaylists.userId, user.id)).orderBy(asc(lmpPlaylists.createdAt)).all()
    const entries = lists.length
      ? db
          .select()
          .from(lmpPlaylistTracks)
          .where(inArray(lmpPlaylistTracks.playlistId, lists.map((p) => p.id)))
          .orderBy(asc(lmpPlaylistTracks.position))
          .all()
      : []
    const playlists = lists.map((p) => ({
      id: p.publicId,
      name: p.name,
      description: p.description,
      ...(p.sourceUrl ? { sourceUrl: p.sourceUrl } : {}),
      updatedAt: iso(p.updatedAt),
      tracks: entries.filter((e) => e.playlistId === p.id && byId.has(e.trackId)).map((e) => e.trackId),
    }))
    c.header('cache-control', 'no-store')
    return c.json({ tracks, liked, history, playlists })
  })

  app.post('/music/liked', async (c) => {
    const { user, libIds } = auth(c)
    const { track } = await readJson(c, TrackBody)
    const found = visibleTrack(libIds, track)
    if (!found) throw notFound()
    db.insert(lmpLikes).values({ userId: user.id, trackId: found.id, likedAt: now() }).onConflictDoNothing().run()
    return c.json({ ok: true })
  })

  app.delete('/music/liked', (c) => {
    const { user, libIds } = auth(c)
    const sent = c.req.query('id') ?? ''
    const id = trackById(db, libIds, sent)?.id ?? sent
    db.delete(lmpLikes).where(and(eq(lmpLikes.userId, user.id), eq(lmpLikes.trackId, id))).run()
    return c.json({ ok: true })
  })

  /**
   * Plays arrive in batches and may be sent again after a lost answer, so each
   * is kept once by its event id. Every submitted id is acknowledged, a play of
   * a song this server doesn't have included (it is dropped), or the Player
   * would send it forever.
   */
  app.post('/music/history/batch', async (c) => {
    const { user, libIds } = auth(c)
    const { events } = await readJson(c, HistoryBody)
    const accepted: string[] = []
    const duplicates: string[] = []
    db.transaction((tx) => {
      for (const event of events) {
        const found = visibleTrack(libIds, event.track)
        if (!found) {
          accepted.push(event.eventId)
          continue
        }
        const added = tx
          .insert(lmpPlays)
          .values({ userId: user.id, eventId: event.eventId, trackId: found.id, playedAt: playedAtMs(event.playedAt), positionSec: event.positionSec ?? 0 })
          .onConflictDoNothing()
          .run()
        ;(added.changes ? accepted : duplicates).push(event.eventId)
      }
      const oldest = tx
        .select({ id: lmpPlays.id })
        .from(lmpPlays)
        .where(eq(lmpPlays.userId, user.id))
        .orderBy(desc(lmpPlays.playedAt), desc(lmpPlays.id))
        .limit(events.length)
        .offset(MAX_PLAYS)
      tx.delete(lmpPlays).where(inArray(lmpPlays.id, oldest)).run()
    })
    return c.json({ accepted, duplicates })
  })

  app.delete('/music/history', (c) => {
    const { user } = auth(c)
    db.delete(lmpPlays).where(eq(lmpPlays.userId, user.id)).run()
    return c.json({ ok: true })
  })

  // ---- Playlists --------------------------------------------------------------------

  const ownPlaylist = (userId: number, publicId: string) => {
    const p = db.select().from(lmpPlaylists).where(and(eq(lmpPlaylists.publicId, publicId), eq(lmpPlaylists.userId, userId))).get()
    if (!p) throw notFound()
    return p
  }

  /** Our songs among `refs`, each once, in order. */
  const songsOf = (libIds: number[], refs: Array<z.infer<typeof TrackRef>>) => {
    const seen = new Set<string>()
    const out: TrackRow[] = []
    for (const ref of refs) {
      const found = visibleTrack(libIds, ref)
      if (found && !seen.has(found.id)) {
        seen.add(found.id)
        out.push(found)
      }
    }
    return out
  }

  const playlistJson = (p: typeof lmpPlaylists.$inferSelect, songs: TrackRow[]) => ({
    id: p.publicId,
    name: p.name,
    description: p.description,
    ...(p.sourceUrl ? { sourceUrl: p.sourceUrl } : {}),
    updatedAt: iso(p.updatedAt),
    tracks: songs.map(trackJson),
  })

  app.post('/music/playlists', async (c) => {
    const { user, libIds } = auth(c)
    const body = await readJson(c, PlaylistCreate)
    const songs = songsOf(libIds, body.tracks ?? [])
    const at = now()
    const created = db.transaction((tx) => {
      const [{ n }] = tx.select({ n: sql<number>`count(*)` }).from(lmpPlaylists).where(eq(lmpPlaylists.userId, user.id)).all() as [{ n: number }]
      if (n >= MAX_PLAYLISTS) throw new ApiError(409, 'too_many_playlists', 'You have too many playlists.')
      const row = tx
        .insert(lmpPlaylists)
        .values({ publicId: newPublicId(), userId: user.id, name: body.name, description: body.description?.trim() ?? '', sourceUrl: body.sourceUrl?.trim() || null, createdAt: at, updatedAt: at })
        .returning()
        .get()
      if (songs.length) tx.insert(lmpPlaylistTracks).values(songs.map((t, i) => ({ playlistId: row.id, trackId: t.id, position: i }))).run()
      return row
    })
    return c.json({ playlist: playlistJson(created, songs) }, 201)
  })

  app.patch('/music/playlists/:id', async (c) => {
    const { user, libIds } = auth(c)
    const body = await readJson(c, PlaylistUpdate)
    const p = ownPlaylist(user.id, c.req.param('id'))
    const songs = body.tracks ? songsOf(libIds, body.tracks) : null
    db.transaction((tx) => {
      tx.update(lmpPlaylists)
        .set({ ...(body.name !== undefined ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description.trim() } : {}), updatedAt: now() })
        .where(eq(lmpPlaylists.id, p.id))
        .run()
      if (!songs) return
      tx.delete(lmpPlaylistTracks).where(eq(lmpPlaylistTracks.playlistId, p.id)).run()
      if (songs.length) tx.insert(lmpPlaylistTracks).values(songs.map((t, i) => ({ playlistId: p.id, trackId: t.id, position: i }))).run()
    })
    return c.json({ ok: true })
  })

  app.delete('/music/playlists/:id', (c) => {
    const { user } = auth(c)
    const p = ownPlaylist(user.id, c.req.param('id'))
    db.delete(lmpPlaylists).where(eq(lmpPlaylists.id, p.id)).run()
    return c.json({ ok: true })
  })

  app.post('/music/playlists/:id/tracks', async (c) => {
    const { user, libIds } = auth(c)
    const { track } = await readJson(c, TrackBody)
    const p = ownPlaylist(user.id, c.req.param('id'))
    const found = visibleTrack(libIds, track)
    if (!found) throw notFound()
    db.transaction((tx) => {
      const [{ n, last }] = tx
        .select({ n: sql<number>`count(*)`, last: sql<number | null>`max(${lmpPlaylistTracks.position})` })
        .from(lmpPlaylistTracks)
        .where(eq(lmpPlaylistTracks.playlistId, p.id))
        .all() as [{ n: number; last: number | null }]
      if (n >= MAX_PLAYLIST_TRACKS) throw new ApiError(409, 'playlist_full', 'This playlist is full.')
      tx.insert(lmpPlaylistTracks).values({ playlistId: p.id, trackId: found.id, position: (last ?? -1) + 1 }).onConflictDoNothing().run()
      tx.update(lmpPlaylists).set({ updatedAt: now() }).where(eq(lmpPlaylists.id, p.id)).run()
    })
    return c.json({ ok: true })
  })

  app.delete('/music/playlists/:id/tracks/:trackId', (c) => {
    const { user } = auth(c)
    const p = ownPlaylist(user.id, c.req.param('id'))
    db.transaction((tx) => {
      tx.delete(lmpPlaylistTracks).where(and(eq(lmpPlaylistTracks.playlistId, p.id), eq(lmpPlaylistTracks.trackId, c.req.param('trackId')))).run()
      tx.update(lmpPlaylists).set({ updatedAt: now() }).where(eq(lmpPlaylists.id, p.id)).run()
    })
    return c.json({ ok: true })
  })

  // ---- Preferences -------------------------------------------------------------------

  const preferencesOf = (userId: number): Record<string, unknown> => {
    const row = db.select().from(lmpPreferences).where(eq(lmpPreferences.userId, userId)).get()
    if (!row) return {}
    try {
      const parsed: unknown = JSON.parse(row.value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }

  /**
   * The Player's first-run welcome picks languages and artists from an online
   * catalogue this server doesn't have, so it is always answered as done.
   * Only the answer says so; what is stored stays the Player's own.
   */
  const withWelcomeDone = (prefs: Record<string, unknown>, user: { createdAt: Date }) => {
    const onboarding = prefs.onboarding && typeof prefs.onboarding === 'object' && !Array.isArray(prefs.onboarding) ? (prefs.onboarding as Record<string, unknown>) : {}
    if (typeof onboarding.completedAt === 'string') return prefs
    return { ...prefs, onboarding: { ...onboarding, completedAt: user.createdAt.toISOString() } }
  }

  app.get('/music/preferences', (c) => {
    const { user } = auth(c)
    c.header('cache-control', 'no-store')
    return c.json({ preferences: withWelcomeDone(preferencesOf(user.id), user) })
  })

  /** A shallow merge into what is kept; a key sent as null is removed. */
  app.put('/music/preferences', async (c) => {
    const { user } = auth(c)
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      throw new ApiError(400, 'invalid_json', 'The request body must be JSON.')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_request', 'Send an object.')
    const wrapped = (body as { preferences?: unknown }).preferences
    const changes = (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped) ? wrapped : body) as Record<string, unknown>
    db.transaction((tx) => {
      const merged: Record<string, unknown> = { ...preferencesOf(user.id) }
      for (const [k, v] of Object.entries(changes)) {
        if (k.length > 64 || k === '__proto__') continue
        if (v === null) delete merged[k]
        else merged[k] = v
      }
      const value = JSON.stringify(merged)
      if (value.length > MAX_PREFERENCES_BYTES) throw new ApiError(413, 'too_large', 'These preferences are too large.')
      tx.insert(lmpPreferences)
        .values({ userId: user.id, value, updatedAt: now() })
        .onConflictDoUpdate({ target: lmpPreferences.userId, set: { value, updatedAt: now() } })
        .run()
    })
    return c.json({ preferences: withWelcomeDone(preferencesOf(user.id), user) })
  })

  // ---- Playback and pictures ----------------------------------------------------------

  app.post('/music/resolve', async (c) => {
    const { key, libIds } = auth(c)
    const { url } = await readJson(c, ResolveBody)
    const ref = parseSourceUrl(sid, url)
    const track = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!track) throw notFound()
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const token = streamToken(deps.secret, track.id, key.publicId, now() + STREAM_LINK_TTL_MS)
    c.header('cache-control', 'no-store')
    return c.json({ result: { ...trackJson(track), audio: audioFormat(track), streamUrl: `${origin}/v1/stream/a-${track.id}?media_token=${token}` } })
  })

  /** The song a signed stream link opens, for a key that still exists and still sees its library. */
  const streamTarget = (trackId: string, token: string) => {
    const keyId = verifyStreamToken(deps.secret, trackId, token, now())
    const owner = keyId ? keyByPublicId(db, keyId) : undefined
    if (!owner) return undefined
    return trackById(db, visibleLibraryIds(db, owner.user), trackId)
  }

  /**
   * Signed stream links share /v1/stream/ with the Provider API's key-in-query
   * links (surfaces/provider.ts); a request without `media_token` is theirs.
   */
  app.on(['GET', 'HEAD'], '/stream/:streamId', async (c: Context, next: Next) => {
    const token = c.req.query('media_token')
    if (token === undefined) return next()
    const trackId = /^a-([0-9A-Za-z]{16})$/.exec(c.req.param('streamId') ?? '')?.[1]
    const track = trackId ? streamTarget(trackId, token) : undefined
    if (!track) throw new ApiError(403, 'link_invalid', 'This link is no longer valid.')
    return serveFile(track.path, { method: c.req.method, range: c.req.header('range'), ifRange: c.req.header('if-range'), within: areaOf(track) })
  })

  /** Whether a stream link still plays, for the Player to tell an expired link from a missing song. */
  app.get('/music/stream', (c) => {
    auth(c)
    let target: URL
    try {
      target = new URL(c.req.query('url') ?? '')
    } catch {
      throw notFound()
    }
    const trackId = /^\/v1\/stream\/a-([0-9A-Za-z]{16})$/.exec(target.pathname)?.[1]
    const token = target.searchParams.get('media_token')
    if (!trackId || !token) throw notFound()
    if (!streamTarget(trackId, token)) throw new ApiError(403, 'link_invalid', 'This link is no longer valid.')
    return c.body(null, 200)
  })

  app.on(['GET', 'HEAD'], '/music/art/:coverId', async (c) => {
    const { libIds } = auth(c)
    const cover = c.req.param('coverId')
    const albumId = cover.startsWith(COVER_PREFIX) ? cover.slice(COVER_PREFIX.length) : ''
    if (!ID.test(albumId)) throw notFound()
    const res = await albumCover(db, libIds, albumId, c.req.method, deps.env.mediaRoot)
    if (!res) throw notFound()
    return res
  })

  // ---- Optional features: search, lyrics, related -------------------------------------

  app.get('/music/search', (c) => {
    const { libIds } = auth(c)
    const q = (c.req.query('q') ?? '').trim().slice(0, 500)
    return c.json({ results: q ? searchTracks(db, libIds, q, 50).map(trackJson) : [] })
  })

  app.get('/music/lyrics', async (c) => {
    const { libIds } = auth(c)
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    let track = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!track) {
      const title = (c.req.query('title') ?? '').trim().toLowerCase()
      const artist = (c.req.query('artist') ?? '').trim().toLowerCase()
      if (title) track = searchTracks(db, libIds, title, 50).find((t) => t.title.toLowerCase() === title && (!artist || t.artistName.toLowerCase() === artist))
    }
    const lyrics = track ? await lyricsOf(track, areaOf(track)) : null
    if (!track || !lyrics || (!lyrics.plain && !lyrics.synced.length)) return c.json({ found: false })
    return c.json({
      found: true,
      instrumental: false,
      source: 'library',
      trackName: track.title,
      artistName: track.artistName,
      plain: lyrics.plain,
      ...(lyrics.synced.length ? { synced: lyrics.synced } : {}),
    })
  })

  /** Songs to play after one: the same artist first, then the same genre, then anything. */
  app.get('/music/related', (c) => {
    const { libIds } = auth(c)
    const ref = parseSourceUrl(sid, c.req.query('sourceUrl'))
    const seed = ref?.kind === 'track' ? trackById(db, libIds, ref.id) : undefined
    if (!seed) return c.json({ results: [] })
    const picks = shuffle(tracksOfArtist(db, libIds, seed.artistId, 200).filter((t) => t.id !== seed.id)).slice(0, 10)
    const seen = new Set([seed.id, ...picks.map((t) => t.id)])
    const more = [...(seed.genre ? randomTracks(db, libIds, 40, { genre: seed.genre, excludeId: seed.id }) : []), ...randomTracks(db, libIds, 40, { excludeId: seed.id })]
    for (const t of more) {
      if (picks.length >= 25) break
      if (seen.has(t.id)) continue
      seen.add(t.id)
      picks.push(t)
    }
    return c.json({ results: shuffle(picks).map(trackJson) })
  })

  return app
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}
