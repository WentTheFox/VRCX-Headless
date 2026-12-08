# VRCX Headless Server

The headless half of [VRCX-Headless](https://github.com/WentTheFox/VRCX-Headless): a Node process that owns `VRCX.sqlite3` and the VRChat API connection, so the UI can run in a browser or on several devices at once without racing on the database.

It runs VRCX's **real** data layer — `src/services/database/**` and `src/services/config.js` are imported unmodified — so it stays in step with upstream instead of forking it. See [`CLAUDE.md`](../CLAUDE.md) for how that works and what the rules are.

> **Status: phases 0–5 done** (see [`CLAUDE.md`](../CLAUDE.md) for the full roadmap). The server owns the database and the VRChat connection, runs the real background stores and the `updateLoop` daemon, and serves an authenticated HTTP/WS API (`serve`) — TOTP auth, a generic `/api/rpc` dispatcher over `database`/`configRepository`/`WebApi`, and `/api/stream` relaying the VRChat pipeline verbatim. Both a browser client (`client-web/`) and an Electron desktop agent (`client-desktop/`) talk to it.

---

## Docker (recommended, incl. Raspberry Pi)

Images are published to GHCR for `linux/amd64` and `linux/arm64`, so a 64-bit Raspberry Pi OS on a Pi 3/4/5 works directly.

```bash
docker pull ghcr.io/wentthefox/vrcx-headless-server:main
```

Create the database (or point at an existing one — see _Using an existing VRCX install_):

```bash
mkdir -p ~/vrcx-data
docker run --rm -v ~/vrcx-data:/data \
  ghcr.io/wentthefox/vrcx-headless-server:main migrate --create
```

Log in to VRChat. This needs `-it`, because it prompts for your password and 2FA code:

```bash
docker run --rm -it -v ~/vrcx-data:/data \
  ghcr.io/wentthefox/vrcx-headless-server:main login
```

Check it worked, then watch live events:

```bash
docker run --rm -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main whoami
docker run --rm -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main pipeline
```

Your VRChat session cookie is stored in `VRCX.sqlite3` on the volume, so later commands do not ask you to log in again.

### docker compose

```yaml
services:
  vrcx:
    image: ghcr.io/wentthefox/vrcx-headless-server:main
    volumes:
      - ./vrcx-data:/data
    ports:
      - '9000:9000'
    environment:
      VRCX_LOG_LEVEL: info
      # Skips browser-driven enrollment (see "TOTP setup" below) —
      # generate one from a checkout with:
      #   node --input-type=module -e "import('./server/src/totp.js').then(({generateTotpSecret}) => console.log(generateTotpSecret()))"
      VRCX_SERVER_TOTP_SECRET: ...
    command: serve
    restart: unless-stopped
```

### Tags

Release tags are `<vrcx-date-no-dots>.<minor>.<patch>` — real semver, with the VRCX version this release is built against as the _major_ number. MINOR bumps on a change that needs this server container itself redeployed/restarted to take effect (server code, the shared data layer, DB schema); PATCH bumps on a client-only change (desktop/web UI) that doesn't, and resets to `0` whenever MINOR bumps. `20260718.1.0` means: built against VRCX `2026.07.18`, the first server-requiring fork release cut against that base. A later client-only release against the same MINOR is `20260718.1.1`; a later server-requiring release is `20260718.2.0`; syncing to a newer VRCX release resets both counters, e.g. `20260801.1.0`.

| Tag            | What it is                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `main`         | latest build of the default branch                                                                                                      |
| `sha-<short>`  | a specific commit                                                                                                                       |
| `20260718.1.0` | one exact, immutable fork release                                                                                                       |
| `20260718.1`   | floating: latest PATCH under that MINOR — this one _does_ move on a client-only release, since the server code behind it hasn't changed |
| `20260718`     | floating: latest fork release built against VRCX `2026.07.18`                                                                           |
| `latest`       | most recent release tag                                                                                                                 |

`docker inspect`'s `org.opencontainers.image.version` label and `... info`'s `server version` line both show the full `20260718.1.0` version (the `info` line also repeats the dotted `2026.07.18` for readability). Maintainers: see CLAUDE.md's "Server/Docker versioning" for how to cut a release.

### Desktop client auto-updates

The Windows and Linux desktop clients update themselves automatically, but only in response to _this server's_ version — not GitHub in general. On every launch (and every server switch, which restarts the process), it asks the configured default server what version it's running and, if a newer release is available **under that server's own MINOR version**, downloads and installs it for you, no confirmation needed.

"Under that server's own MINOR" matters because PATCH releases are client-only by definition — the server never needed a code change or a redeploy to produce one, so the running server's own PATCH can genuinely lag behind the newest one published. The client isn't held back by that: it's offered the newest PATCH under the server's MINOR even if the server itself is still reporting an older PATCH. A MINOR mismatch is different — that always means the server container itself was rebuilt, and is still the trigger for the client to move onto a whole new release line.

That means **the server's own code never updates itself** — updating it (i.e. bumping MINOR) is always a manual step, same as any other container here: bump the image tag (`docker compose pull` + recreate, e.g. via `docker compose up -d` or your own restart tooling) to whichever floating tag you track (`20260718`, `20260718.1`, or a pinned `20260718.1.0`). Once the container comes back up on the new version, any desktop client connected to it will catch up on its own the next time it reconnects. A client with no server connection, or connected to a server whose MINOR hasn't changed, just picks up newer PATCH releases on its own without anyone touching the server at all.

### Web client auto-updates

The browser client is the one exception, and it needs no restart either. The same PATCH logic applies: when a desktop client checks for updates (`GET /api/update-info`, also used by Settings → Fork Update → Retry), and once at `serve` startup, the server looks at the newest release under its own MINOR and — if it is newer than what is installed — downloads that release's `VRCX-Headless-Web_<version>.tar.gz` asset, verifies its SHA-256 digest, and swaps it into `<VRCX_DATA_DIR>/web-client/`.

`serve` serves from that directory when a bundle is installed (falling back to the `build/html-web` baked into the image), resolving the file per request, so the next page load in the browser gets the new client — no restart, no redeploy, no browser cache to clear (`index.html` is sent `no-cache`, hashed chunks immutable). The previous bundle is kept alongside it so a browser that loaded the old page a moment before the swap can still fetch its old chunks. In Docker the directory is on `/data`, so an installed bundle also survives a container restart; a fresh volume just installs again on the next check.

- Only releases under the server's own MINOR are installed (a MINOR still means "redeploy me"), and nothing is ever installed without a `sha256:` digest from GitHub, or over an already-installed newer bundle.
- `VRCX_WEB_BUNDLE_UPDATE=0` disables the automatic path; `pnpm run server -- update-web-bundle [--force]` runs it by hand (it works regardless of that variable).
- The check is event-driven, not polled: it reuses the existing update-check call and its 30-minute cache.

---

## Running from a checkout

Requires Node ≥ 22.5 for the server itself (`node:sqlite` with `setReturnArrays`); the repo as a whole asks for Node ≥ 24.15.

```bash
pnpm install --frozen-lockfile
pnpm run server -- info
pnpm run server -- migrate
pnpm run server -- login
```

`pnpm run server -- <command>` is the same entrypoint the container uses. Run the server's tests with `pnpm run test:server`.

---

## Commands

| Command                                    | What it does                                                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `info`                                     | Where the database is, its schema version, who is logged in                                                                                                                             |
| `migrate [--user=usr_…]`                   | Runs VRCX's own migration layer against the database                                                                                                                                    |
| `tables`                                   | Row counts per table                                                                                                                                                                    |
| `query "SELECT …"`                         | Read-only query, printed as positional rows                                                                                                                                             |
| `reset-activity-cache [--force]`           | Wipes the cached Activity/Overlap tables; they rebuild from the game log and feed. Refuses while `serve`/`pipeline` hold the write lock                                                 |
| `dedupe-group-changes [--apply] [--force]` | Removes duplicate `groupChange` notifications (same group and message within 10s). Dry run unless `--apply`, which writes a `.pre-dedupe-<timestamp>.bak` copy first                    |
| `check-update [--force] [--json]`          | Checks GitHub for a newer upstream VRCX release and whether this fork has a matching one. Exits 1 when a sync is needed and no fork release exists yet; `--force` bypasses the 6h cache |
| `update-web-bundle [--force]`              | Installs the newest PATCH release's web client bundle into the data directory; `serve` serves it from the next page load on. Normally automatic, `--force` bypasses the 30-minute cache |
| `login`                                    | Logs in to VRChat, prompting for credentials and 2FA                                                                                                                                    |
| `whoami`                                   | Shows the logged-in account                                                                                                                                                             |
| `logout`                                   | Clears the session (keeps saved credentials)                                                                                                                                            |
| `pipeline`                                 | Connects to the VRChat event pipeline and streams events                                                                                                                                |
| `setup-totp`                               | Sets the TOTP secret that protects `serve`'s HTTP/WS server                                                                                                                             |
| `serve`                                    | Starts the HTTP/WS server and the `updateLoop` daemon                                                                                                                                   |

Options: `--db=PATH`, `--user=ID`, `--create`, `--force`, `--apply`, `--json`, `--username=NAME`, `--endpoint=URL`, `--websocket=URL`, `--tls-cert=PATH`, `--tls-key=PATH`.

`--user` is only needed to create per-user tables for an account the database has never seen; `login` does it for you, and existing accounts are discovered through `sqlite_schema`.

`serve` requires a VRChat login to relay pipeline events over `/api/stream`, but not for `/api/rpc` — `database`/`configRepository` access works without one. It logs a warning and continues if there's no saved session, rather than refusing to start.

If `pnpm run prod-web` has been built (`build/html-web`), `serve` also serves it as the static web client at `/` — same-origin, so the browser never needs CORS. Without a build there, `serve` still works as an API-only server (`/api/*` and `/api/stream`). When one has been installed by the updater (see [Web client auto-updates](#web-client-auto-updates)), `<VRCX_DATA_DIR>/web-client/` is served instead, with the built copy as the fallback.

Looking for the Electron desktop client instead? See [`client-desktop/README.md`](../client-desktop/README.md) for how to build and connect it to a `serve` instance.

## TOTP setup

`serve` is protected by a rotating 6-digit code from a standard 2FA app — not a static password. There's no default, and no backup/recovery codes, so pick whichever of these fits how you're setting it up.

### First time, via the browser (recommended)

Nothing to run up front. The moment `serve` starts with no secret configured yet, it logs a warning and starts anyway — opening the web client shows a QR code and the raw secret instead of a login form:

1. Scan the QR with any 2FA app (Bitwarden, Google Authenticator, 1Password, Authy, …) — or type the secret in by hand if your app doesn't scan.
2. Enter the current 6-digit code to confirm.
3. You're logged in immediately — no separate login step afterward.

This only works **once**. The instant a code is confirmed, the secret is saved, and the browser can never see it — or a new one — again: `/api/totp/setup`/`/api/totp/confirm` both refuse unconditionally from then on, logged in or not. There is no "regenerate" button anywhere in the UI, on purpose (see Resetting, below).

### First time, via the CLI

Useful before a web client is built, or for a fully non-interactive/scripted setup:

```bash
pnpm run server -- setup-totp
# or, in the container (needs -it — it's an interactive prompt):
docker run --rm -it -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main setup-totp
```

Prints the secret and an `otpauth://` URI (most 2FA apps can import directly from the URI; paste the secret in by hand otherwise), then asks for the current code before saving anything — same confirm-before-persist behaviour as the browser flow.

`VRCX_SERVER_TOTP_SECRET` (below) skips enrollment entirely, if you'd rather generate a secret yourself and hand it to `serve` as a fixed environment variable.

### Resetting / rotating

Lost your 2FA device, or just want to re-pair? Run `setup-totp` again — **from the CLI only**, meaning shell access to the machine running `serve`. This is deliberate, not a missing feature: the browser is never trusted to reset TOTP on its own, even from an already-logged-in session, so a compromised browser tab alone can never lock you out or hand your account to someone else. `setup-totp` overwrites the existing secret unconditionally — there's no "are you sure", since running it at all already requires the access level that would make one meaningless.

If you've lost your 2FA device **and** don't have shell access either, there's no recovery — that's the tradeoff of no backup codes. The only way out is to clear the stored secret directly in the database with `serve` stopped:

```bash
sqlite3 ~/.config/VRCX/VRCX.sqlite3 "DELETE FROM configs WHERE name = 'VRCX_ServerTotpSecret'"
```

(The CLI's own `query` command can't do this — it opens the database read-only on purpose.) `serve`'s next start picks up the missing secret and falls back to first-time enrollment.

## API keys (read-only external access)

Off by default; set `VRCX_API_ENABLED=1` to enable persistent, scope-limited API
keys and a read-only `/api/v1/*` API, optionally on its own public-only port
(`VRCX_PUBLIC_API_PORT`). Full guide: [`docs/external-api.md`](../docs/external-api.md).

## Environment

| Variable                      | Meaning                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VRCX_DATABASE`               | Absolute path to `VRCX.sqlite3`                                                                                                                                                                                                             |
| `VRCX_DATA_DIR`               | VRCX app data directory (`/data` in the container)                                                                                                                                                                                          |
| `VRCX_DB_BACKUPS`             | Startup safety copies of `VRCX.sqlite3` to keep in `backups/` next to it (default `5`; `0` disables). See [Startup database backups](#startup-database-backups)                                                                             |
| `VRCX_USER_CACHE_TTL`         | Seconds a stored user may be served instead of asking VRChat (default `7 days`)                                                                                                                                                             |
| `VRCX_ENTITY_CACHE_FRESH_TTL` | Seconds a stored world/avatar may be served cache-first instead of asking VRChat (default `60`)                                                                                                                                             |
| `AVTRDB_CONTACT`              | Your contact (email, Discord or URL), sent in the User-Agent to api.avtrdb.com. Required for avatar-database lookups, see [avtrDB lookups](#avtrdb-avatar-database-lookups)                                                                 |
| `VRCX_LOG_LEVEL`              | `debug` \| `info` \| `warn` \| `error` (default `info`)                                                                                                                                                                                     |
| `VRCHAT_PASSWORD`             | Password for a non-interactive `login`                                                                                                                                                                                                      |
| `VRCHAT_2FA_CODE`             | Two-factor code for a non-interactive `login`                                                                                                                                                                                               |
| `VRCHAT_2FA_SECRET`           | Base32 TOTP secret from the VRChat account's own authenticator enrollment — generates a fresh code on every login/re-login, so an unattended auto-login retry can clear a TOTP challenge without `VRCHAT_2FA_CODE` (good for only one code) |
| `VRCX_SERVER_TOTP_SECRET`     | Base32 TOTP secret for `serve`, instead of running `setup-totp`                                                                                                                                                                             |
| `VRCX_SERVER_HOST`            | HTTP/WS bind address (default `0.0.0.0`)                                                                                                                                                                                                    |
| `VRCX_SERVER_PORT`            | HTTP/WS bind port (default `9000`)                                                                                                                                                                                                          |
| `VRCX_UPDATE_REPO`            | GitHub repo (`owner/name` or URL) desktop clients fetch updates from (default `WentTheFox/VRCX-Headless`); forces and locks it - the desktop client's Settings → Fork Update repo field is otherwise shared via the server config           |
| `VRCX_WEB_BUNDLE_UPDATE`      | `0` disables the automatic web client bundle update (default: on). See [Web client auto-updates](#web-client-auto-updates)                                                                                                                  |
| `GITHUB_TOKEN`                | Optional GitHub API token for `check-update` and the desktop updater's release lookup (`GH_TOKEN` also works); lifts the anonymous 60/hour rate limit to 5000/hour                                                                          |
| `VRCX_SERVER_TLS_CERT`        | PEM certificate file, instead of `--tls-cert`                                                                                                                                                                                               |
| `VRCX_SERVER_TLS_KEY`         | PEM private key file, instead of `--tls-key`                                                                                                                                                                                                |
| `HTTPS_PROXY`                 | Honoured when `NODE_USE_ENV_PROXY=1` (set in the image)                                                                                                                                                                                     |

---

## Startup database backups

`serve` writes a safety copy of `VRCX.sqlite3` **before** it opens the
database, which is also before the app mounts and runs its migration layer.
The copies live in a `backups/` folder next to the database file
(`VRCX.sqlite3` → `backups/VRCX-<timestamp>.sqlite3.gz`) and
`VRCX_DB_BACKUPS` copies are kept — default `5`, `0` disables, and
`--db-backups=N` overrides the env var for one run. They are the newest
copies, except that one is an older "anchor": the newest copy taken at least
a day before the latest start, or the oldest copy while none is that old.
A copy is taken on every start, so without the anchor a crash loop (or
restarting a few times while diagnosing) would replace every copy from
before the data went bad within a few seconds. With `1`, only the newest
copy is kept. A custom
`VRCX_DATABASE=/srv/foo/VRCX.sqlite3` keeps its copies in
`/srv/foo/backups/`, not in the app data directory.

Each copy is one consistent, gzip-compressed file: it is taken with SQLite's
`VACUUM INTO`, which reads through the WAL, so writes that had not been
checkpointed yet are included. A VRCX database is mostly text, so it usually
compresses to a small fraction of its size, which is what makes keeping
several copies cheap. If SQLite cannot read the database at all (corruption),
the server falls back to compressed raw files — the main database plus a
`.sqlite3-wal.gz` sidecar when a WAL exists — and logs a warning. `serve`
takes the database write lock before copying, so no other `serve`/`pipeline`
can be writing during the copy (a second instance fails to start instead).

`serve` starts its HTTP listener **before** taking the copy and holds incoming
requests (and WebSocket upgrades) until the database is open, so a client that
connects during a slow backup waits inside its own timeout instead of getting
a connection error.

The folder sits inside the same volume as the database, so the copies survive
container recreation. They are not copied off the machine: size is capped at
N compressed copies, and an old copy is deleted only after a new one is safely
on disk.

To restore, stop the server and decompress a snapshot over the live files.
Delete `-wal`/`-shm` first — otherwise SQLite replays the old WAL over the
restored file:

```bash
docker compose stop
rm -f vrcx-data/VRCX.sqlite3-wal vrcx-data/VRCX.sqlite3-shm
gunzip -c vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3.gz > vrcx-data/VRCX.sqlite3
# only if the snapshot was a raw-copy fallback with a WAL sidecar:
test -f vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3-wal.gz &&
  gunzip -c vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3-wal.gz > vrcx-data/VRCX.sqlite3-wal
docker compose start
```

For a non-container install, use the database's own directory instead of
`vrcx-data/`.

---

## avtrDB avatar database lookups

The avatar tab on a user's profile and the avatar search query
[avtrDB](https://avtrdb.com) (`api.avtrdb.com`). Its operator requires every
client to identify itself with an application name, a version and **contact
information**, and blocks clients it can't reach. The rules are in the
[avtrDB FAQ, "General Use / SLA / CDN / Scraping / Agentic Use"](https://avtrdb.com/faq#06_public_use).
Summary of what applies here:

- Personal, non-commercial use only, unless agreed otherwise.
- The User-Agent must look like `app/1.2.3 (contact@me.here)`. The server sends
  `VRCX-Headless/<version> (<AVTRDB_CONTACT>)`; the stock `VRCX <version>` agent
  has no contact and gets a Cloudflare 403 HTML page (which used to surface as a
  `JSON.parse` error on `<`).
- Endpoints are rate-limited, and the CDN (avatar images) should not be used
  without asking.
- All automated/agentic access, including from coding assistants, is prohibited
  unless agreed with the operator first.

Set `AVTRDB_CONTACT` to something the operator can actually reach. **Until you
do, avatar-database lookups are disabled**: the server sends no request at all
and the lookup fails with an error naming this variable. An unset, empty or
`example.com`/`.org`/`.net` value counts as not set. Requests to every other host,
VRChat included, are unaffected.

## Using an existing VRCX install

The server resolves the database exactly the way the desktop app does, so it will find an existing install:

1. `VRCX_DATABASE`
2. `VRCX_DatabaseLocation` in `VRCX.json`
3. `<appdata>/VRCX/VRCX.sqlite3` — `%APPDATA%` on Windows, `$XDG_CONFIG_HOME` (default `~/.config`) elsewhere

Cookies and saved credentials are stored in the same format the .NET app uses, so both can read the same file.

> **Back up `VRCX.sqlite3` before pointing the server at a real install**, and do not run the desktop app and the server against the same file at the same time. SQLite is in WAL mode and will not corrupt, but VRCX assumes it is the only writer.

`serve` and `pipeline` enforce this for **this fork's own processes**: each takes an exclusive lock (a `<database>.lock` PID file next to it) the moment it opens the database, and a second `serve`/`pipeline` against the same file refuses to start with a clear "already running (pid N)" error instead of racing the first one. `migrate` checks the same lock and refuses to run against a live `serve`/`pipeline` unless `--force` is passed — migrating out from under a live writer is the single riskiest way to corrupt the database. The lock releases automatically on a clean shutdown (Ctrl-C/SIGTERM) and is cleaned up automatically if a previous process crashed and left a stale one behind. It also holds between containers sharing one data volume (a second compose service, a `docker run --rm ... migrate` beside a running server, or a new container started before the old one stops): the holder refreshes the lock file every 10 seconds, and a lock from another container counts as held until it has gone 60 seconds without a refresh. So after a hard kill of the container (`docker kill`, OOM, power loss), the restarted `serve` logs that it is waiting and starts once the old lock has gone a minute without a refresh; a second server against a live one is refused within a few seconds. The refresh runs on its own thread, so long database work (a `VACUUM`, the startup backup, a migration) does not make a running server look dead. If a server finds its lock taken over anyway (the whole process was suspended for over a minute), it logs that and shuts down with a non-zero exit code rather than write alongside the new holder. Delete `<database>.lock` by hand if you're sure nothing else is using the database. This can't stop an old, unmodified desktop build from opening the same file directly — it has no idea this lockfile convention exists — which is exactly why the warning above still applies regardless.

## Security notes

- **VRChat credentials are stored the way upstream VRCX stores them.** With no primary password set, the password is saved in `savedCredentials` in **plaintext**, exactly as the desktop app does it. This is upstream behaviour, not something this fork introduced; treat `VRCX.sqlite3` as a secret.
- **`serve`'s own auth is TOTP, not a static password** (see "TOTP setup" above for setup/reset). A rotating 6-digit code from a 2FA app is worthless outside its 30-second window even if sniffed in transit — a real improvement over a static password given the common deployment is plain HTTP on a home network. The _secret_ backing it is still the one long-lived credential (same threat model a password hash had), so `VRCX.sqlite3` remains something to treat as a secret either way.
- **`serve`'s cookie has no `Secure` flag by default.** The common deployment is a home-network Docker container over plain HTTP, so requiring TLS out of the box would just break that. Two ways to get TLS: put a reverse proxy in front, or point `serve` at a cert/key pair directly (`--tls-cert`/`--tls-key`, or `VRCX_SERVER_TLS_CERT`/`VRCX_SERVER_TLS_KEY`) — when either is used, the session cookie gains `Secure` automatically. Desktop clients only install updates from a custom `VRCX_UPDATE_REPO` (or Settings repo) over an https or loopback connection; over plain HTTP they accept only `WentTheFox/VRCX-Headless` releases, since the update answer could come from anyone on the network. `HttpOnly`/`SameSite=Strict` alone protect against XSS/CSRF, not eavesdropping on the wire, so exposing `serve` past a network you trust without one of these two is not safe.
- **Sessions are signed, stateless tokens (180-day expiry) that survive a `serve` restart.** Both clients call `/api/session/refresh` on every launch, which rotates a still-valid token into a fresh one with a full new expiry — so reopening the app within the window keeps sliding it forward, effectively "stay logged in indefinitely" as long as it's reopened at least once every 180 days. Nothing about that changes the trust model: treat a leaked session token as equivalent to a leaked TOTP code either way.
- **`/api/rpc` exposes `database`/`configRepository`'s full real method surface**, the same one the desktop app itself uses locally with no additional restriction — the authenticated session is the security boundary, not per-method filtering. Don't run `serve` on a database you wouldn't otherwise trust the network it's exposed to.
- The container runs as the non-root `node` user and writes only to `/data`.
