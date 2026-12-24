# Last Media Server

> [!WARNING]
> **Early Alpha - Security not tested.** Features, settings and the database can
> change without notice, and there is no published release or Docker image.
> Don't rely on it for your library yet, and be careful about opening it to the
> internet.

A self-hosted media server for your own films, TV and music. Run it with one
Docker command, manage it from your browser, and play your library in Halo,
Last Music Player or any Subsonic-compatible music app.

Last Media Server ships no media and nothing that fetches media. It serves
only the files you put in it, plus results from other servers you choose to
link.

## What it does

- **Films and TV** for Halo, as a Stremio-protocol add-on: catalogues, search,
  your files as streams on matching titles, sidecar subtitles.
- **Music** for Last Music Player through its Provider API or as a
  playback addon, and for Subsonic and OpenSubsonic apps: browse, search,
  stream with seeking, covers, timed lyrics.
- **A browser console** to add folders, fix unmatched titles, manage people and
  their keys, and manage add-ons: other servers you link, shown in the order
  and with the logos you choose.
- **Outside access from the console**: reach the server at your own domain
  with HTTPS, through a built-in Cloudflare Tunnel or your own reverse proxy.
  A guided page walks through each step and checks the result.
- **One account per person**: one owner and any number of invited people,
  each with a name and password on this server and per-library access. The
  same account signs in to the console and to Halo, through the server's
  built-in OpenID Connect sign-in. Nothing else to run or set up.
- **Keys** for apps that don't sign in (Last Music Player, Subsonic apps, Halo
  without an account): revocable, one per device.
- **No accounts needed elsewhere**: metadata comes from tags, local files and
  a free public catalogue. Your own free TMDB key is optional and adds people
  search and IMDb links in Halo.

Not included, by design: playback in the browser, transcoding, photos and
books.

## Quick start

```sh
MEDIA_DIR=/srv/media docker compose -f docker/compose.yml up -d --build
docker logs last-media-server   # shows the one-time setup code
```

Open `http://<your-server>:4810`, enter the setup code, and add your folders.

`MEDIA_DIR` is mounted read only. Point it at a broad parent, such as your
media drive or NAS share, rather than one folder: the console then browses
everything inside it, shows what each folder holds, and you pick library
folders there without editing the compose file again. For several drives,
`docker/compose.yml` shows how to mount each one.

## Connect Halo

[Halo](https://github.com/xMags/Halo) is a media center with native apps for
Windows, Linux, Android and Android TV. It connects in one of two ways, both
shown under **Connect apps** in the console:

- **Sign in to this server:** in Halo, choose **Use your own server** and enter
  `https://<your-server>/halo`, then sign in with your name and password here.
  Your add-ons, library, progress and settings stay on this server and sync
  between your devices. Needs Halo 2.0.0 or newer, and an https address unless
  Halo runs on the same PC: see the next section.
- **Without an account:** choose **Create a Halo key** and paste the address it
  shows into Halo's add-ons. Your home network address works. The key is part
  of that address, so treat it like a password.

## Use it as a playback addon in Last Music Player

The Player can find music anywhere and play it from this server whenever your
library has the song:

1. In the console, open **Connect apps** and choose **Create a Last Music
   Player key**.
2. In the Player, open **Addons** and choose **Add a playback addon**.
3. Enter `http://<your-server>:4810/player` at home, or
   `https://<your-server>/player` from outside, and the key.

It also adds rows to the Player's Home: recently added music, and, if you sign
in to this server with the Player too, what you played and your playlists. Only
your own files are offered, not songs from linked servers, and nothing is
converted: AIFF, APE, WavPack, `.alac` and `.oga` files are left out.

## Reaching it from outside your home

Open **Outside access** in the console and pick one:

- **Cloudflare Tunnel** (recommended): works on any connection, with no router
  changes. Create a tunnel in your Cloudflare account, paste its install
  command into the console, and add a route to `http://localhost:4810`. The
  server runs the tunnel itself; nothing else to install.
- **Your own reverse proxy**: for a home with a public IP address. Point a DNS
  record at your home, forward ports 80 and 443, and add the Caddy or Nginx
  configuration the console fills in for your domain. Don't forward port 4810
  itself: the server trusts what a proxy on your home network says about each
  visitor, so it should only be reachable through the proxy.

Either way, the console checks that the address really reaches this server
before handing it to your apps. Switching between the two pauses the other
one; its settings stay for when you switch back.

## Security in brief

- Media folders are mounted read only; the server never writes to them.
- App keys, session tokens and sign-in tokens are stored only as hashes;
  passwords with Argon2id. A key opens only the app it was made for, unless
  you made it for any app. Apps never see a password: they sign in through the server's
  sign-in page (OpenID Connect with PKCE, via the certified `oidc-provider`
  library), and changing a password or removing a person ends their app
  sign-ins. Media links are signed and tied to a key, so revoking a key
  ends its links.
- A new server can only be claimed with a code printed to its own log.
- A Cloudflare Tunnel token is stored encrypted with the server's secret and
  is never sent back to the browser. An outside address is used only after
  the server proves, with a signed challenge, that it reaches this server.
- Your TMDB key is stored the same way, encrypted and never sent back.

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

This product uses the TMDB API but is not endorsed or certified by TMDB.
