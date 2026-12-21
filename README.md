# Last Media Server

> [!WARNING]
> **Not ready for use yet.** Last Media Server is under active development.
> Features, settings and the database can change without notice, and there is
> no published release or Docker image. Don't rely on it for your library yet.

A self-hosted media server for your own films, TV and music. Run it with one
Docker command, manage it from your browser, and play your library in Halo,
Last Music Player or any Subsonic-compatible music app.

Last Media Server ships no media and nothing that fetches media. It serves
only the files you put in it, plus results from other servers you choose to
link.

## What it does

- **Films and TV** for Halo, as a Stremio-protocol add-on: catalogues, search,
  your files as streams on matching titles, sidecar subtitles.
- **Music** for Last Music Player through its Provider API, and for Subsonic
  and OpenSubsonic apps: browse, search, stream with seeking, covers, timed
  lyrics.
- **A browser console** to add folders, fix unmatched titles, manage people and
  their keys, and link other servers.
- **One account per person**: one owner and any number of invited people,
  each with a name and password on this server and per-library access. The
  same account signs in to the console and to Halo, through the server's
  built-in OpenID Connect sign-in. Nothing else to run or set up.
- **Keys** for apps that don't sign in (Last Music Player, Subsonic apps, Halo
  without an account): revocable, one per device.
- **No accounts needed elsewhere**: metadata comes from tags, local files and
  a free public catalogue. A TMDB key is optional.

Not included, by design: playback in the browser, transcoding, photos and
books.

## Quick start

```sh
MEDIA_DIR=/srv/media docker compose -f docker/compose.yml up -d --build
docker logs last-media-server   # shows the one-time setup code
```

Open `http://<your-server>:4810`, enter the setup code, and add your folders.

## Security in brief

- Media folders are mounted read only; the server never writes to them.
- App keys and session tokens are stored only as hashes; passwords with
  Argon2id. Apps never see a password: they sign in through the server's
  sign-in page (OpenID Connect with PKCE, via the certified `oidc-provider`
  library), and changing a password or removing a person ends their app
  sign-ins. Media links are signed and tied to a key, so revoking a key
  ends its links.
- A new server can only be claimed with a code printed to its own log.

## Development

Node 24 and pnpm 10.

```sh
pnpm install
pnpm dev          # server on :4810 with a local dev-data/ folder
pnpm --filter @lms/web dev   # console with hot reload on :5173
pnpm test
pnpm typecheck
pnpm build
```

Layout: `apps/server` (Hono, Drizzle, SQLite), `apps/web` (the console, Vite
and React), `packages/protocol` (shared types), `docker/`.

## Licence

AGPL-3.0-only. See [LICENSE](LICENSE).
