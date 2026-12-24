import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { keyByPublicId, visibleLibraryIds } from '../auth/access.js'
import { resolveKey } from '../auth/keys.js'
import { getSetting } from '../config/settings.js'
import { type AppDeps, forwardedTrusted } from '../context.js'
import { episodes, libraries, mediaFiles, subtitles, titles } from '../db/schema.js'
import { type ProbeInfo, audioTrackLabel, pictureLabel, qualityLabel } from '../library/probe.js'
import { catalogExtraProblem } from '../links/service.js'
import { linkToken, verifyLinkToken } from '../media/signing.js'
import { stillSourceFor } from '../media/stills.js'
import { VERSION } from '../version.js'
import { artworkBase, formatBytes, likePattern, linkName, publicOrigin, serverId } from './common.js'
import { bingeGroup, episodesIn, hasEpisodeCopies } from './nextEpisode.js'

/**
 * Stremio add-on protocol for Halo. The key is the first path segment, as the
 * protocol expects configuration to live in the add-on address.
 *
 * Ids: titles matched in the public catalogue use their IMDb id (`tt…`,
 * episodes `tt…:S:E`) so Halo's other catalogues also find our files; the rest
 * use `lms:<publicId>` (episodes `lms:<publicId>:S:E`).
 */

const PAGE = 100
type TitleRow = typeof titles.$inferSelect
type StremioType = 'movie' | 'series'

const stremioType = (t: 'movie' | 'show'): StremioType => (t === 'show' ? 'series' : 'movie')
const titleId = (t: TitleRow) => t.imdbId ?? `lms:${t.publicId}`

/** A probed length as the protocol writes runtimes (`96 min`), which Halo reads to rank sources. */
export function runtimeText(seconds: number | null | undefined): string | undefined {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return undefined
  return `${Math.max(1, Math.round(seconds / 60))} min`
}

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')

const probedSeconds =(probe: string | null) => (probe ? (JSON.parse(probe) as ProbeInfo).durationSec : null)

interface ParsedId {
  imdbId: string | null
  publicId: string | null
  season: number | null
  episode: number | null
}

/** `tt123`, `tt123:1:2`, `lms:abc`, `lms:abc:1:2`. */
export function parseId(raw: string): ParsedId | null {
  const parts = raw.split(':')
  let imdbId: string | null = null
  let publicId: string | null = null
  let rest: string[]
  if (parts[0] === 'lms' && parts[1] && /^[0-9A-Za-z]{16}$/.test(parts[1])) {
    publicId = parts[1]
    rest = parts.slice(2)
  } else if (parts[0] && /^tt\d{5,10}$/.test(parts[0])) {
    imdbId = parts[0]
    rest = parts.slice(1)
  } else return null
  if (rest.length === 0) return { imdbId, publicId, season: null, episode: null }
  if (rest.length !== 2 || !rest.every((p) => /^\d{1,4}$/.test(p))) return null
  return { imdbId, publicId, season: Number(rest[0]), episode: Number(rest[1]) }
}

/** `skip=100&search=foo&genre=Drama` as the protocol sends it. */
/**
 * The extra segment exactly as sent, still percent-encoded. The router's own
 * param is already decoded, and decoding it again as a query string would split
 * "Tom %26 Jerry" at the & and turn + into a space.
 */
function rawExtra(c: Context): string | undefined {
  if (c.req.param('extra') === undefined) return undefined
  return new URL(c.req.url).pathname.split('/').pop()
}

function parseExtra(extra: string | undefined): Record<string, string> {
  if (!extra) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(extra.replace(/\.json$/, ''))) out[k] = v
  return out
}

/**
 * Set by the Halo account routes (halo/routes.ts) when they ask this add-on in process: the server's
 * own files only, because the linked add-ons are listed to Halo beside it. A request over the network
 * never carries it.
 */
export interface OwnFilesOnly {
  lmsOwnFilesOnly?: boolean
}
const ownFilesOnly = (c: Context) => (c.env as OwnFilesOnly | undefined)?.lmsOwnFilesOnly === true

export function addonRoutes(deps: AppDeps) {
  const { db } = deps
  const app = new Hono()

  app.use('*', async (c, next) => {
    await next()
    c.header('access-control-allow-origin', '*')
    if (!c.res.headers.has('cache-control')) c.header('cache-control', 'private, max-age=60')
  })
  app.options('*', (c) => c.body(null, 204, { 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, OPTIONS' }))

  /** The key's user and the library ids they may see, or a 401. */
  const auth = (c: Context) => {
    const found = resolveKey(db, c.req.param('key') ?? '', 'halo', deps.now())
    if (!found) return null
    return { user: found.user, key: found.key, libIds: visibleLibraryIds(db, found.user) }
  }
  const unauthorized = (c: Context) => c.json({ err: 'This add-on address is no longer valid. Get a new one from your server.' }, 401)

  /** Who may see a title's pictures: the key its signed address was made with, or the key itself in addresses made before those. */
  const artAuth = (c: Context, titlePublicId: string) => {
    const keyId = verifyLinkToken(deps.secret, 'a', titlePublicId, c.req.param('key') ?? '')
    if (!keyId) return auth(c)
    const found = keyByPublicId(db, keyId)
    return found ? { ...found, libIds: visibleLibraryIds(db, found.user) } : null
  }

  /** Artwork addresses on this server for a title's pictures. */
  const artFor = (c: Context, t: TitleRow, keyPublicId: string) => {
    const base = artworkBase(deps.secret, publicOrigin(c, forwardedTrusted(c, deps)), t.publicId, keyPublicId)
    return (file: string) => `${base}/${file}`
  }

  /** Titles that have at least one file someone can play. */
  const playable = sql`exists (select 1 from ${mediaFiles} where ${mediaFiles.titleId} = ${titles.id} and ${mediaFiles.status} != 'ignored')`

  /** When a title last gained a file: a new episode brings its show back to the front of the row. */
  const newestFileAt = sql`(select max(${mediaFiles.addedAt}) from ${mediaFiles} where ${mediaFiles.titleId} = ${titles.id} and ${mediaFiles.status} != 'ignored')`

  app.get('/:key/manifest.json', async (c) => {
    const a = auth(c)
    if (!a) return unauthorized(c)
    await deps.links.fillManifests()
    const libs = a.libIds.length
      ? db.select().from(libraries).where(and(inArray(libraries.id, a.libIds), ne(libraries.kind, 'music'))).orderBy(asc(libraries.createdAt)).all()
      : []
    const catalogs = libs.map((lib) => {
      const genres = new Set<string>()
      for (const r of db.select({ g: titles.genres }).from(titles).where(eq(titles.libraryId, lib.id)).all()) {
        for (const g of r.g ? (JSON.parse(r.g) as string[]) : []) genres.add(g)
      }
      return {
        type: lib.kind === 'shows' ? 'series' : 'movie',
        id: `lib-${lib.publicId}`,
        name: lib.name,
        extra: [
          { name: 'search', isRequired: false },
          { name: 'skip', isRequired: false },
          ...(genres.size ? [{ name: 'genre', isRequired: false, options: [...genres].sort() }] : []),
        ],
      }
    })
    // Linked add-ons are passed on whole: their catalogues after ours, and their
    // types and id prefixes added to ours, so apps ask this server for their titles.
    const linked = ownFilesOnly(c) ? [] : deps.links.addons()
    for (const { link, manifest } of linked) {
      if (link.hideCatalogs) continue
      for (const cat of manifest.catalogs) catalogs.push({ ...cat, id: `ln-${link.publicId}-${cat.id}` } as (typeof catalogs)[number])
    }
    const types = new Set<string>(['movie', 'series'])
    for (const { manifest } of linked) {
      for (const t of manifest.types) types.add(t)
      for (const cat of manifest.catalogs) types.add(cat.type)
    }
    const resource = (name: string) => {
      const ownTypes = name === 'meta' || name === 'stream' || name === 'subtitles' ? ['movie', 'series'] : []
      const rTypes = new Set<string>(ownTypes)
      // Asked for its own files only, it describes only titles no catalogue knows; the rest are the linked add-ons'.
      const prefixes = new Set<string>(name === 'meta' && ownFilesOnly(c) ? ['lms:'] : ['lms:', 'tt'])
      let anyId = false
      for (const { manifest } of linked) {
        for (const r of manifest.resources) {
          if ((typeof r === 'string' ? r : r.name) !== name) continue
          for (const t of typeof r === 'string' ? manifest.types : (r.types ?? manifest.types)) rTypes.add(t)
          const p = typeof r === 'string' ? manifest.idPrefixes : (r.idPrefixes ?? manifest.idPrefixes)
          if (!p || !p.length) anyId = true
          else for (const x of p) prefixes.add(x)
        }
      }
      return { name, types: [...rTypes], ...(anyId ? {} : { idPrefixes: [...prefixes] }) }
    }
    const resources = [resource('meta'), resource('stream'), resource('subtitles')]
    return c.json({
      id: `org.lastmediaserver.${serverId(deps.secret)}`,
      version: VERSION,
      name: getSetting(db, 'serverName'),
      description: 'Your own films and TV, from your Last Media Server.',
      resources: ['catalog', ...resources],
      types: [...types],
      catalogs,
      ...(resources.every((r) => 'idPrefixes' in r) ? { idPrefixes: [...new Set(resources.flatMap((r) => r.idPrefixes ?? []))] } : {}),
      behaviorHints: { configurable: false, configurationRequired: false },
      /**
       * The add-ons this server already asks on the app's behalf, so an app can leave
       * its own copy of each out, as Halo does with add-ons its server provides. Matched
       * on the manifest address; only its SHA-256 is sent, because add-on addresses can
       * carry the owner's personal keys.
       */
      providedAddons: linked.map(({ link, manifest }) => ({ id: manifest.id, transportUrlSha256: sha256Hex(`${link.url}/manifest.json`) })),
    })
  })

  const catalog = async (c: Context, catId: string, extraRaw: string | undefined) => {
    const a = auth(c)
    if (!a) return unauthorized(c)
    const linkedCat = /^ln-([0-9A-Za-z]{16})-(.{1,256})$/.exec(catId)
    if (linkedCat && !ownFilesOnly(c)) {
      const extra = parseExtra(extraRaw)
      const problem = catalogExtraProblem(extra)
      if (problem) return c.json({ err: problem }, 400)
      const res = await deps.links.addonCatalog(linkedCat[1]!, c.req.param('type') ?? '', linkedCat[2]!, extra)
      return res ? c.json(res) : c.json({ err: "That catalogue couldn't be read." }, 502)
    }
    const lib = catId.startsWith('lib-')
      ? db.select().from(libraries).where(eq(libraries.publicId, catId.slice(4))).get()
      : undefined
    if (!lib || !a.libIds.includes(lib.id) || lib.kind === 'music') return c.json({ metas: [] })
    const extra = parseExtra(extraRaw)
    const skip = Math.min(Math.max(Number(extra.skip) || 0, 0), 1_000_000)
    const conds = [eq(titles.libraryId, lib.id), playable]
    if (extra.search) conds.push(sql`${titles.name} LIKE ${likePattern(extra.search.slice(0, 100))} ESCAPE '\\'`)
    if (extra.genre) conds.push(sql`exists (select 1 from json_each(${titles.genres}) where value = ${extra.genre})`)
    const newestFirst = desc(lib.kind === 'shows' ? newestFileAt : titles.addedAt)
    const rows = db.select().from(titles).where(and(...conds)).orderBy(newestFirst, asc(titles.id)).limit(PAGE).offset(skip).all()
    return c.json({ metas: rows.map((t) => metaPreview(t, artFor(c, t, a.key.publicId))) })
  }
  // The last path segment keeps its `.json`, so it is stripped here.
  app.get('/:key/catalog/:type/:file', (c) => catalog(c, c.req.param('file').replace(/\.json$/, ''), undefined))
  app.get('/:key/catalog/:type/:id/:extra', (c) => catalog(c, c.req.param('id'), rawExtra(c)))

  /** Titles in the user's libraries for an id, with the files that back them. */
  const lookup = (libIds: number[], id: ParsedId, type: StremioType) => {
    if (!libIds.length) return []
    const kind = type === 'series' ? 'show' : 'movie'
    const where = [inArray(titles.libraryId, libIds), eq(titles.type, kind)]
    where.push(id.imdbId ? eq(titles.imdbId, id.imdbId) : eq(titles.publicId, id.publicId!))
    return db.select().from(titles).where(and(...where)).all()
  }

  app.get('/:key/meta/:type/:id', async (c) => {
    const a = auth(c)
    if (!a) return unauthorized(c)
    const type = c.req.param('type') as StremioType
    const rawId = c.req.param('id').replace(/\.json$/, '')
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(type) || rawId.length > 256) return c.json({ meta: null }, 404)
    // Titles of this server's own are described here; any other id as the linked add-ons
    // describe it, in their order, and only when none does, from this server's copy.
    if (!rawId.startsWith('lms:') && !ownFilesOnly(c)) {
      const linked = await deps.links.addonMeta(type, rawId)
      if (linked) return c.json(linked)
    }
    const id = parseId(rawId)
    if (!id || id.season !== null || (type !== 'movie' && type !== 'series')) return c.json({ meta: null }, 404)
    const [t] = lookup(a.libIds, id, type)
    if (!t) return c.json({ meta: null }, 404)
    const art = artFor(c, t, a.key.publicId)
    const meta: Record<string, unknown> = {
      ...metaPreview(t, art),
      background: art(t.background ? 'background.jpg' : 'frame-wide.jpg'),
      description: t.overview ?? undefined,
    }
    if (t.type === 'movie') {
      meta.behaviorHints = { defaultVideoId: titleId(t) }
      // The longest copy: a shorter one is more likely a trailer or a cut.
      const lengths = db
        .select({ probe: mediaFiles.probe })
        .from(mediaFiles)
        .where(and(eq(mediaFiles.titleId, t.id), ne(mediaFiles.status, 'ignored')))
        .all()
        .map((f) => probedSeconds(f.probe) ?? 0)
      meta.runtime = runtimeText(Math.max(0, ...lengths))
    } else {
      meta.videos = seriesVideos(t, art)
    }
    return c.json({ meta })
  })

  /** Episodes we have files for, named from stored metadata when known. */
  const seriesVideos = (t: TitleRow, art: (file: string) => string) => {
    const files = db
      .select({ season: mediaFiles.season, episode: mediaFiles.episode, episodeEnd: mediaFiles.episodeEnd, probe: mediaFiles.probe })
      .from(mediaFiles)
      .where(and(eq(mediaFiles.titleId, t.id), ne(mediaFiles.status, 'ignored')))
      .all()
    const known = new Map(
      db.select().from(episodes).where(eq(episodes.titleId, t.id)).all().map((e) => [`${e.season}:${e.episode}`, e]),
    )
    /** Episode key to its length in seconds; a file holding several episodes is shared out evenly. */
    const have = new Map<string, number>()
    for (const f of files) {
      const held = episodesIn(f)
      const share = (probedSeconds(f.probe) ?? 0) / held.length
      for (const e of held) {
        const k = `${f.season}:${e}`
        have.set(k, Math.max(have.get(k) ?? 0, share))
      }
    }
    return [...have.keys()]
      .map((k) => k.split(':').map(Number) as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .map(([season, episode]) => {
        const e = known.get(`${season}:${episode}`)
        return {
          id: `${titleId(t)}:${season}:${episode}`,
          title: e?.name ?? `Episode ${episode}`,
          season,
          episode,
          runtime: runtimeText(have.get(`${season}:${episode}`)),
          released: e?.released ?? undefined,
          thumbnail: e?.thumbnail ? art(`s${season}e${episode}.jpg`) : undefined,
          overview: e?.overview ?? undefined,
        }
      })
  }

  /** Files for a stream or subtitles request. */
  const filesFor = (libIds: number[], type: StremioType, raw: string) => {
    const id = parseId(raw)
    if (!id) return []
    if (type === 'series' && id.season === null) return []
    if (type === 'movie' && id.season !== null) return []
    const ts = lookup(libIds, id, type)
    if (!ts.length) return []
    const conds = [inArray(mediaFiles.titleId, ts.map((t) => t.id)), ne(mediaFiles.status, 'ignored')]
    if (id.season !== null && id.episode !== null) {
      conds.push(eq(mediaFiles.season, id.season), lte(mediaFiles.episode, id.episode), gte(mediaFiles.episodeEnd, id.episode))
    }
    return db.select().from(mediaFiles).where(and(...conds)).orderBy(desc(mediaFiles.size)).all()
  }

  /** Whether the show these files belong to has several copies of any episode. */
  const showHasCopies = (files: ReadonlyArray<typeof mediaFiles.$inferSelect>) => {
    const titleIds = [...new Set(files.flatMap((f) => f.titleId ?? []))]
    if (!titleIds.length) return false
    const all = db
      .select({ season: mediaFiles.season, episode: mediaFiles.episode, episodeEnd: mediaFiles.episodeEnd })
      .from(mediaFiles)
      .where(and(inArray(mediaFiles.titleId, titleIds), ne(mediaFiles.status, 'ignored')))
      .all()
    return hasEpisodeCopies(all)
  }

  const subtitleList = (origin: string, keyPublicId: string, fileIds: number[]) => {
    if (!fileIds.length) return []
    return db
      .select()
      .from(subtitles)
      .where(inArray(subtitles.mediaFileId, fileIds))
      .orderBy(asc(subtitles.forced), asc(subtitles.id))
      .all()
      .map((s) => ({
        id: `lms-${s.publicId}`,
        url: `${origin}/media/s/${s.publicId}/${linkToken(deps.secret, 's', s.publicId, keyPublicId)}/${linkName(s.path)}`,
        lang: s.forced ? forcedLanguage(s.lang) : s.lang,
      }))
  }

  app.get('/:key/stream/:type/:id', async (c) => {
    const a = auth(c)
    if (!a) return unauthorized(c)
    const type = c.req.param('type') as StremioType
    const rawId = c.req.param('id').replace(/\.json$/, '')
    const files = filesFor(a.libIds, type, rawId)
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const sid = serverId(deps.secret)
    const name = getSetting(db, 'serverName')
    const hasCopies = showHasCopies(files)
    const streams = files.map((f) => {
      const probe = f.probe ? (JSON.parse(f.probe) as ProbeInfo) : null
      const quality = qualityLabel(probe)
      const picture = pictureLabel(probe)
      const audio = probe?.audio.map(audioTrackLabel).join(', ')
      return {
        url: `${origin}/media/f/${f.publicId}/${linkToken(deps.secret, 'f', f.publicId, a.key.publicId)}/${linkName(f.path)}`,
        // "Instant": the file is served as it is, with no download first. Apps such as
        // Halo read that word to label and rank a source as starting at once.
        name: `${name}\n${picture ? `${picture} · ` : ''}Instant`,
        // The size comes last: Halo takes the first "5.1" it finds for the speaker layout, and a file can be 5.1 GB.
        title: [path.basename(f.path), [quality, audio, formatBytes(f.size)].filter(Boolean).join(' · ')].join('\n'),
        subtitles: subtitleList(origin, a.key.publicId, [f.id]),
        behaviorHints: {
          filename: path.basename(f.path),
          videoSize: f.size,
          bingeGroup: bingeGroup(sid, picture, hasCopies),
          notWebReady: true,
        },
      }
    })
    // Linked add-ons come after the owner's own files.
    // `lms:` ids are this server's own; no other service could know them.
    const linked = rawId.startsWith('lms:') || ownFilesOnly(c) ? [] : await deps.links.addonStreams(type, rawId, { origin, keyPublicId: a.key.publicId })
    return c.json({ streams: [...streams, ...linked] })
  })

  const subtitlesHandler = async (c: Context) => {
    const a = auth(c)
    if (!a) return unauthorized(c)
    const type = c.req.param('type') as StremioType
    const rawId = (c.req.param('id') ?? '').replace(/\.json$/, '')
    const files = filesFor(a.libIds, type, rawId)
    const origin = publicOrigin(c, forwardedTrusted(c, deps))
    const own = subtitleList(origin, a.key.publicId, files.map((f) => f.id))
    const linked = rawId.startsWith('lms:') || ownFilesOnly(c) ? [] : await deps.links.addonSubtitles(type, rawId, parseExtra(rawExtra(c)), { origin, keyPublicId: a.key.publicId })
    return c.json({ subtitles: [...own, ...linked] })
  }
  /**
   * A title's picture from the local copy, saved on first request. If it
   * can't be had, the app is sent to the catalogue's own address instead.
   */
  app.on(['GET', 'HEAD'], '/:key/art/:titleId/:file', async (c) => {
    const a = artAuth(c, c.req.param('titleId'))
    if (!a) return unauthorized(c)
    const t = a.libIds.length
      ? db.select().from(titles).where(and(eq(titles.publicId, c.req.param('titleId')), inArray(titles.libraryId, a.libIds))).get()
      : undefined
    if (!t) return c.json({ err: 'Not found.' }, 404)
    const file = c.req.param('file')
    let source: string | null = null
    if (file === 'frame.jpg' || file === 'frame-wide.jpg') {
      // A picture from the title's own video, for titles without catalogue art.
      const src = stillSourceFor(db, t.id)
      const img = src ? await deps.stills.get(src, file === 'frame.jpg' ? 'poster' : 'wide') : null
      if (!img) return c.json({ err: 'Not found.' }, 404)
      // Shorter than catalogue art: the file behind it can change under the same address.
      const headers = { 'content-type': 'image/jpeg', 'content-length': String(img.size), 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' }
      if (c.req.method === 'HEAD') return c.body(null, 200, headers)
      return c.body(new Uint8Array(fs.readFileSync(img.file)), 200, headers)
    }
    if (file === 'poster.jpg') source = t.poster
    else if (file === 'background.jpg') source = t.background
    else {
      const m = /^s(\d{1,4})e(\d{1,4})\.jpg$/.exec(file)
      if (m) source = db.select({ t: episodes.thumbnail }).from(episodes).where(and(eq(episodes.titleId, t.id), eq(episodes.season, Number(m[1])), eq(episodes.episode, Number(m[2])))).get()?.t ?? null
    }
    if (!source) return c.json({ err: 'Not found.' }, 404)
    const img = await deps.artwork.get(source)
    if (!img) return /^https?:\/\//i.test(source) ? c.redirect(source, 302) : c.json({ err: 'Not found.' }, 404)
    const headers = { 'content-type': img.type, 'content-length': String(img.size), 'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff' }
    if (c.req.method === 'HEAD') return c.body(null, 200, headers)
    return c.body(new Uint8Array(fs.readFileSync(img.file)), 200, headers)
  })

  app.get('/:key/subtitles/:type/:id/:extra', subtitlesHandler)
  app.get('/:key/subtitles/:type/:id', subtitlesHandler)

  return app
}

const languageNames = new Intl.DisplayNames('en', { type: 'language' })

/**
 * A forced file holds only the lines spoken in another language. It is named in
 * words ("English (forced)") rather than by code, so that an app choosing
 * subtitles by language never takes it for the full ones.
 */
function forcedLanguage(lang: string): string {
  return lang === 'und' ? 'Forced' : `${languageNames.of(lang) ?? lang} (forced)`
}

function metaPreview(t: TitleRow, art: (file: string) => string) {
  return {
    id: t.imdbId ?? `lms:${t.publicId}`,
    type: stremioType(t.type),
    name: t.name,
    poster: art(t.poster ? 'poster.jpg' : 'frame.jpg'),
    posterShape: 'poster' as const,
    releaseInfo: t.releaseInfo ?? (t.year ? String(t.year) : undefined),
    genres: t.genres ? (JSON.parse(t.genres) as string[]) : undefined,
  }
}
