# Last Media Server

A self-hosted media server for your own films, TV and music. Run it with one
Docker command, manage it from your browser, and play your library in Halo,
Last Music Player or any Subsonic-compatible music app.

Last Media Server ships no media. It serves only the files you put in it.

> Early development. Not ready for use yet.

## Quick start

```sh
docker compose -f docker/compose.yml up -d
docker logs last-media-server   # shows the one-time setup code
```

Then open `http://<your-server>:4810` and enter the setup code.

## Licence

AGPL-3.0-only. See [LICENSE](LICENSE).
