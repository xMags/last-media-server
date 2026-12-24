# Contributing to Last Media Server

Thanks for your interest in Last Media Server. It is maintained by one person
in their spare time, so review time is limited. Please read this guide before
opening an issue or a pull request: contributions that do not follow it are
closed without review.

The server is an early alpha. Features, settings and the database can still
change without notice.

## Issues first

Every pull request needs an issue that a maintainer has accepted.

- **Bug reports:** include the server version (**Overview** in the console),
  what the server runs on, the app if one is involved, the steps to reproduce,
  what you expected and what happened. Search the existing issues first.
- **Feature requests:** describe the problem you want solved, not only the
  solution. Not every request fits the project, and a request is not a promise.
- **Security problems:** do not open a public issue. Follow the
  [security policy](SECURITY.md) instead.

Never paste keys, passwords, the setup code, a Cloudflare Tunnel token or your
server's public address. Halo's add-on address contains a key, so treat it like
a password. Replace the private part with `<redacted>`, and check logs and
screenshots too.

## Pull requests

Open a pull request only for an accepted issue, and link it in the
description. Keep it to that one change.

These are closed without review:

- Pull requests with no accepted issue.
- Typo, wording, formatting or whitespace changes on their own.
- Refactors, renames or "cleanups" nobody asked for.
- Dependency bumps, unless an issue asks for one.
- Changes that add playback in the browser, transcoding, photos or books. They
  are left out by design.
- Changes that fetch media, or that get around DRM or other copy protection.
- Generated code the author has not built, run and understood. If an AI tool
  wrote a substantial part of your change, say so; you stay responsible for
  every line.
- Anything with copyrighted media, private values (real server addresses, keys,
  passwords, accounts) or code you are not free to license under the AGPL-3.0.

### Before you submit

1. Follow the existing code style (`.editorconfig`).
2. Add or update tests when you change behaviour.
3. Run the checks, and say in the pull request which ones you ran. You need
   Node 24 and pnpm 10. In the repository root:

   ```sh
   pnpm install
   pnpm typecheck
   pnpm test
   pnpm build
   ```

4. Use `example.com` or a `.test` name for made-up addresses in code, tests
   and docs.
5. Describe what changed for the user, and include screenshots for visual
   changes.

### Commit messages

One line, in the [Conventional Commits](https://www.conventionalcommits.org/)
style, under 72 characters, saying what changed:

```text
fix(scan): keep a show when one episode has no air date
feat(console): show which folders a library uses
```

## Licence

Last Media Server is licensed under the
[GNU Affero General Public License v3.0](LICENSE). By submitting a
contribution, you agree that it is licensed under the same terms.
