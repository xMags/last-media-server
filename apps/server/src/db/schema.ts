import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * Integer `id` columns never leave the server. Anything a client sees or sends
 * back is a `publicId`: random, unguessable and stable.
 */

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    name: text('name').notNull(),
    role: text('role', { enum: ['owner', 'member'] }).notNull(),
    /** Argon2id PHC string. A member has none until they set one through their invite. */
    passwordHash: text('password_hash'),
    allLibraries: integer('all_libraries', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastActiveAt: integer('last_active_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    uniqueIndex('users_name_unique').on(sql`lower(${t.name})`),
    // At most one owner, enforced by the database rather than by request order.
    uniqueIndex('users_one_owner').on(t.role).where(sql`${t.role} = 'owner'`),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    /** SHA-256 of the session token; the token itself is only in the browser cookie. */
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user').on(t.userId)],
)

export const KEY_APPS = ['halo', 'lmp', 'subsonic', 'any'] as const
export type KeyApp = (typeof KEY_APPS)[number]

export const accessKeys = sqliteTable(
  'access_keys',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    app: text('app', { enum: KEY_APPS }).notNull(),
    /** SHA-256 of the key. Keys carry ~190 bits of randomness, so a fast hash is enough. */
    keyHash: text('key_hash').notNull().unique(),
    /** Last four characters, so the owner can tell keys apart. */
    last4: text('last4').notNull(),
    /**
     * Subsonic keys only: the key encrypted with the server secret (AES-256-GCM).
     * Subsonic token sign-in sends md5(password + salt), which can only be
     * checked against the plain key. Null for every other key.
     */
    secretEnc: text('secret_enc'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('access_keys_user').on(t.userId)],
)

/** One-time links that let a member set their password. At most one live invite per member. */
export const invites = sqliteTable('invites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** SHA-256 of the token; the token itself is only in the link. */
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
})

export const LIBRARY_KINDS = ['movies', 'shows', 'music'] as const
export type LibraryKind = (typeof LIBRARY_KINDS)[number]

export const libraries = sqliteTable('libraries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  publicId: text('public_id').notNull().unique(),
  name: text('name').notNull(),
  kind: text('kind', { enum: LIBRARY_KINDS }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  lastScanAt: integer('last_scan_at', { mode: 'timestamp_ms' }),
  /** Last scan problem shown to the owner (e.g. a folder that went missing), or null. */
  lastScanError: text('last_scan_error'),
})

export const libraryFolders = sqliteTable(
  'library_folders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    /** Absolute, resolved path inside the media root. */
    path: text('path').notNull(),
  },
  (t) => [uniqueIndex('library_folders_unique').on(t.libraryId, t.path)],
)

/** Libraries a member may see when `users.all_libraries` is false. */
export const userLibraries = sqliteTable(
  'user_libraries',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
  },
  (t) => [uniqueIndex('user_libraries_pk').on(t.userId, t.libraryId)],
)

/** A film or a show, as one library knows it. */
export const titles = sqliteTable(
  'titles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    type: text('type', { enum: ['movie', 'show'] }).notNull(),
    /** Normalised title + year from file names; how files find their title on rescans. */
    matchKey: text('match_key').notNull(),
    name: text('name').notNull(),
    year: integer('year'),
    imdbId: text('imdb_id'),
    overview: text('overview'),
    poster: text('poster'),
    background: text('background'),
    /** JSON array of strings. */
    genres: text('genres'),
    releaseInfo: text('release_info'),
    addedAt: integer('added_at', { mode: 'timestamp_ms' }).notNull(),
    /** When metadata was last looked up (found or not); null means not yet tried. */
    metaCheckedAt: integer('meta_checked_at', { mode: 'timestamp_ms' }),
    /** Set when the owner picked the match by hand; lookups never replace it. */
    manual: integer('manual', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    uniqueIndex('titles_match').on(t.libraryId, t.type, t.matchKey),
    index('titles_imdb').on(t.imdbId),
  ],
)

export const episodes = sqliteTable(
  'episodes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    titleId: integer('title_id')
      .notNull()
      .references(() => titles.id, { onDelete: 'cascade' }),
    season: integer('season').notNull(),
    episode: integer('episode').notNull(),
    name: text('name'),
    overview: text('overview'),
    thumbnail: text('thumbnail'),
    released: text('released'),
  },
  (t) => [uniqueIndex('episodes_unique').on(t.titleId, t.season, t.episode)],
)

export const FILE_STATUSES = ['matched', 'unmatched', 'ignored'] as const

export const mediaFiles = sqliteTable(
  'media_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    size: integer('size').notNull(),
    mtimeMs: integer('mtime_ms').notNull(),
    titleId: integer('title_id').references(() => titles.id, { onDelete: 'set null' }),
    season: integer('season'),
    episode: integer('episode'),
    /** Last episode in a multi-episode file (S01E01E02), else equal to `episode`. */
    episodeEnd: integer('episode_end'),
    status: text('status', { enum: FILE_STATUSES }).notNull(),
    problem: text('problem'),
    /** The owner fixed this file's match by hand; rescans keep it while the file is unchanged. */
    manual: integer('manual', { mode: 'boolean' }).notNull().default(false),
    /** JSON from ffprobe, see library/probe.ts. */
    probe: text('probe'),
    addedAt: integer('added_at', { mode: 'timestamp_ms' }).notNull(),
    /** Scan generation that last saw the file; older ones are gone from disk. */
    seenAt: integer('seen_at').notNull(),
  },
  (t) => [
    uniqueIndex('media_files_path').on(t.path),
    index('media_files_title').on(t.titleId),
    index('media_files_library').on(t.libraryId, t.status),
  ],
)

export const subtitles = sqliteTable(
  'subtitles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    mediaFileId: integer('media_file_id')
      .notNull()
      .references(() => mediaFiles.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    /** ISO 639-2 code (eng, ger, ...), or 'und'. */
    lang: text('lang').notNull(),
    format: text('format', { enum: ['srt', 'vtt', 'ass', 'ssa'] }).notNull(),
    forced: integer('forced', { mode: 'boolean' }).notNull().default(false),
    seenAt: integer('seen_at').notNull(),
  },
  (t) => [uniqueIndex('subtitles_path').on(t.path), index('subtitles_file').on(t.mediaFileId)],
)

/** Music is read from tags. Artists and albums belong to one library, like titles. */
export const artists = sqliteTable(
  'artists',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Normalised name; how tracks find their artist. */
    nameKey: text('name_key').notNull(),
  },
  (t) => [uniqueIndex('artists_key').on(t.libraryId, t.nameKey)],
)

export const albums = sqliteTable(
  'albums',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    /** The album artist (or the track artist when no album artist is tagged). */
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    /**
     * Set on albums joined from songs by different artists that carry no album
     * artist (MusicScanner.joinAlbums): which folder and year they came from, so
     * two such albums of one name stay apart. Empty on every other album.
     */
    groupKey: text('group_key').notNull().default(''),
    year: integer('year'),
    genre: text('genre'),
    /** A cover image next to the tracks (cover.jpg, folder.png...). */
    coverPath: text('cover_path'),
    /** A track whose file carries an embedded picture, used when there is no cover file. */
    coverTrackId: integer('cover_track_id'),
    addedAt: integer('added_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [uniqueIndex('albums_key').on(t.libraryId, t.artistId, t.nameKey, t.groupKey), index('albums_artist').on(t.artistId)],
)

/** One row per audio file; the file's public id is the track's public id. */
export const tracks = sqliteTable(
  'tracks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    mediaFileId: integer('media_file_id')
      .notNull()
      .unique()
      .references(() => mediaFiles.id, { onDelete: 'cascade' }),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    albumId: integer('album_id')
      .notNull()
      .references(() => albums.id, { onDelete: 'cascade' }),
    /** The track's main artist (may differ from the album artist on compilations). */
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** The public id of the file this one is an identical copy of; lists leave copies out (music/copies.ts). */
    copyOf: text('copy_of'),
    /** Everyone the file credits, when that is more than the main artist: guests are found by search. */
    artistCredit: text('artist_credit'),
    /** The file names an album but no album artist, so its album artist is worked out from the songs beside it. */
    albumArtistGuessed: integer('album_artist_guessed', { mode: 'boolean' }).notNull().default(false),
    trackNo: integer('track_no'),
    discNo: integer('disc_no'),
    durationMs: integer('duration_ms'),
    year: integer('year'),
    genre: text('genre'),
    codec: text('codec'),
    bitrate: integer('bitrate'),
    sampleRate: integer('sample_rate'),
    bitDepth: integer('bit_depth'),
    hasPicture: integer('has_picture', { mode: 'boolean' }).notNull().default(false),
    /** Lyrics from the file's tags: LRC text when timed, plain text otherwise. */
    lyrics: text('lyrics'),
    /** A sidecar .lrc or .txt next to the file. */
    lyricsPath: text('lyrics_path'),
  },
  (t) => [
    index('tracks_album').on(t.albumId),
    index('tracks_artist').on(t.artistId),
    index('tracks_library').on(t.libraryId),
  ],
)

/**
 * Other servers the owner links by address. Their results are merged into
 * ours. Music is passed on by this server (links/relay.ts); videos play
 * straight from the add-on unless the owner has them passed on too.
 */
export const LINK_KINDS = ['addon', 'provider'] as const
export const linkedServices = sqliteTable('linked_services', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  publicId: text('public_id').notNull().unique(),
  kind: text('kind', { enum: LINK_KINDS }).notNull(),
  name: text('name').notNull(),
  /** Add-ons: the base address (manifest address without /manifest.json). Providers: the base address. */
  url: text('url').notNull(),
  /** A provider's key, encrypted with the server secret; null when the service needs none. */
  tokenEnc: text('token_enc'),
  /** Add-ons: the manifest's types, resources and id prefixes, as JSON, to know what to ask it for. */
  manifest: text('manifest'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  /** The owner's order within a kind: the order services are asked in and shown to apps. */
  position: integer('position').notNull().default(0),
  /** Add-ons: keep their catalogues out of apps (rows on Halo's Home) while still asking them for the rest. */
  hideCatalogs: integer('hide_catalogs', { mode: 'boolean' }).notNull().default(false),
  /** Add-ons: videos and subtitles are passed on by this server, so apps never see the add-on's links (links/relayLinks.ts). */
  relayed: integer('relayed', { mode: 'boolean' }).notNull().default(false),
  /** Whether it was on the home network when linked; only then may requests to it reach private addresses. Null until known. */
  onHomeNetwork: integer('on_home_network', { mode: 'boolean' }),
  /** The owner's logo address, for a service whose manifest has none (or a worse one). Shown in the console and Halo. */
  logoUrl: text('logo_url'),
  lastCheckAt: integer('last_check_at', { mode: 'timestamp_ms' }),
  /** Last failure seen when asking the service, shown to the owner; null when it answered. */
  lastError: text('last_error'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (t) => [uniqueIndex('linked_services_kind_url').on(t.kind, t.url)])

/*
 * What a member keeps in Halo when signed in with this server (halo/routes.ts):
 * their own add-ons, library, watch history and app settings. The shapes and
 * the sync rules follow Halo's own server (apps/api/src/schema.ts), so the app
 * cannot tell the two apart. Times are Unix milliseconds as the app sends them.
 */

/** A member's own add-ons, in their order. Add-ons for everyone are the server's own and its linked ones. */
export const haloAddons = sqliteTable(
  'halo_addons',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    transportUrl: text('transport_url').notNull(),
    /** Opaque id the app addresses the add-on by, so its address never has to travel back. */
    id: text('id').notNull(),
    /** The manifest as fetched when the add-on was added (JSON). */
    manifest: text('manifest').notNull(),
    position: integer('position').notNull(),
    hideCatalogs: integer('hide_catalogs', { mode: 'boolean' }).notNull().default(false),
    addedAt: integer('added_at').notNull(),
  },
  (t) => [uniqueIndex('halo_addons_user_url').on(t.userId, t.transportUrl), uniqueIndex('halo_addons_id').on(t.id)],
)

export const haloLibrary = sqliteTable(
  'halo_library',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    poster: text('poster'),
    addedAt: integer('added_at').notNull(),
    /** Set on removal: the row stays as a tombstone so the removal reaches every device. */
    removedAt: integer('removed_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('halo_library_pk').on(t.userId, t.id)],
)

export const haloWatchStates = sqliteTable(
  'halo_watch_states',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    videoId: text('video_id').notNull(),
    itemId: text('item_id').notNull(),
    positionSec: real('position_sec').notNull(),
    durationSec: real('duration_sec').notNull(),
    watched: integer('watched', { mode: 'boolean' }).notNull(),
    name: text('name'),
    poster: text('poster'),
    /** Set on removal from the history; reads leave such rows out. */
    removedAt: integer('removed_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('halo_watch_states_pk').on(t.userId, t.videoId), index('halo_watch_states_item').on(t.userId, t.itemId)],
)

export const haloSettings = sqliteTable('halo_settings', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** The app's settings object (JSON). */
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

/**
 * What each person keeps in Last Music Player when signed in with this
 * server (lmp/account.ts): likes, plays, playlists and app preferences.
 * Songs are named by their public id, not a foreign key, so a rescan that
 * briefly drops a file keeps them; reads leave out songs no longer visible.
 */
export const lmpLikes = sqliteTable(
  'lmp_likes',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    trackId: text('track_id').notNull(),
    likedAt: integer('liked_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.trackId] })],
)

export const lmpPlays = sqliteTable(
  'lmp_plays',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The app's id for the play, so a resent batch is not counted twice. */
    eventId: text('event_id').notNull(),
    trackId: text('track_id').notNull(),
    playedAt: integer('played_at').notNull(),
    positionSec: real('position_sec').notNull(),
  },
  (t) => [uniqueIndex('lmp_plays_event').on(t.userId, t.eventId), index('lmp_plays_recent').on(t.userId, t.playedAt)],
)

export const lmpPlaylists = sqliteTable(
  'lmp_playlists',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    publicId: text('public_id').notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Where a saved collection came from, as the app sent it. */
    sourceUrl: text('source_url'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('lmp_playlists_user').on(t.userId)],
)

export const lmpPlaylistTracks = sqliteTable(
  'lmp_playlist_tracks',
  {
    playlistId: integer('playlist_id')
      .notNull()
      .references(() => lmpPlaylists.id, { onDelete: 'cascade' }),
    trackId: text('track_id').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.playlistId, t.trackId] }), index('lmp_playlist_tracks_order').on(t.playlistId, t.position)],
)

export const lmpPreferences = sqliteTable('lmp_preferences', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** The app's preferences object (JSON). */
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  /** JSON-encoded value. */
  value: text('value').notNull(),
})

/**
 * What the built-in sign-in service (oidc/) keeps between requests: sign-ins
 * in progress, signed-in browsers, grants, codes and tokens, one row each,
 * keyed by the library's model name and the hash of its id. The payload is the
 * library's own JSON, encrypted with the server secret. `accountId` is the
 * user's public id, so everything a person holds can be revoked at once.
 */
export const oidcPayloads = sqliteTable(
  'oidc_payloads',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    payload: text('payload').notNull(),
    grantId: text('grant_id'),
    uid: text('uid'),
    userCode: text('user_code'),
    accountId: text('account_id'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    consumedAt: integer('consumed_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index('oidc_payloads_grant').on(t.grantId),
    index('oidc_payloads_uid').on(t.uid),
    index('oidc_payloads_account').on(t.accountId),
    index('oidc_payloads_expires').on(t.expiresAt),
  ],
)
