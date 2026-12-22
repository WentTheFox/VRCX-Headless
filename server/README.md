# VRCX Headless Server

The headless half of [VRCX-Headless](https://github.com/WentTheFox/VRCX-Headless): a Node process that owns `VRCX.sqlite3` and the VRChat API connection, so the UI can run in a browser or on several devices at once without racing on the database.

It runs VRCX's **real** data layer (`src/services/database/**` and `src/services/config.js`, unmodified), so it stays in step with upstream. It serves an authenticated HTTP/WS API (`serve`) used by the browser client (`client-web/`) and the Electron desktop client (`client-desktop/`). How it works: [`AGENTS.md`](../AGENTS.md).

---

## Docker (recommended, incl. Raspberry Pi)

Images are published to GHCR for `linux/amd64` and `linux/arm64` (64-bit Raspberry Pi OS on a Pi 3/4/5 works).

```bash
docker pull ghcr.io/wentthefox/vrcx-headless-server:main
```

Create the database (or use an existing one, see _Using an existing VRCX install_):

```bash
mkdir -p ~/vrcx-data
docker run --rm -v ~/vrcx-data:/data \
  ghcr.io/wentthefox/vrcx-headless-server:main migrate --create
```

Log in to VRChat (`-it`: it prompts for your password and 2FA code):

```bash
docker run --rm -it -v ~/vrcx-data:/data \
  ghcr.io/wentthefox/vrcx-headless-server:main login
```

Check it worked, then watch live events:

```bash
docker run --rm -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main whoami
docker run --rm -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main pipeline
```

The VRChat session cookie is stored in `VRCX.sqlite3` on the volume, so later commands don't ask you to log in again.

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
      # Optional: skips browser enrollment (see "TOTP setup"). Generate one from a checkout with:
      #   node --input-type=module -e "import('./server/src/totp.ts').then(({generateTotpSecret}) => console.log(generateTotpSecret()))"
      VRCX_SERVER_TOTP_SECRET: ...
    command: serve
    restart: unless-stopped
    # Room for a clean stop: the server writes what is queued, then saves the VRChat session, which takes longer
    # than Docker's 10 s default on a busy database.
    stop_grace_period: 30s
```

### Tags

Releases are `<vrcx-date-no-dots>.<minor>.<patch>`: `20260718.1.0` is the first release built on VRCX `2026.07.18`. MINOR bumps when the server must be redeployed (server code, data layer, schema); PATCH bumps for client-only changes and resets on the next MINOR. A newer VRCX base restarts at `<date>.1.0`.

- `main`: latest build of the default branch
- `sha-<short>`: one commit
- `20260718.1.0`: one exact, immutable release
- `20260718.1`: latest PATCH under that MINOR
- `20260718`: latest release on VRCX `2026.07.18`
- `latest`: most recent release

The image's `org.opencontainers.image.version` label and `info`'s `server version` line show the full version. Maintainers: [`docs/release.md`](../docs/release.md).

### Updates

The **server itself never updates itself**: pull the new image and recreate the container (e.g. `docker compose pull && docker compose up -d`). Only MINOR releases need this.

- **Desktop clients** update themselves at every launch (and server switch) to the newest release **under the connected server's MINOR**, with no confirmation. PATCH releases are client-only, so clients get them without the server changing.
- **The browser client** updates too, without a restart: when a desktop client checks for updates, and at `serve` startup, the server installs the newest release's `VRCX-Headless-Web_<version>.tar.gz` under its MINOR into `<VRCX_DATA_DIR>/web-client/` (SHA-256 verified, never downgrading) and serves it from the next page load, for as long as it is a newer PATCH of the server's MINOR (after a redeploy to another MINOR, or with a bundle no newer than the server, the image's bundle is served until a matching one is installed). The previous bundle is kept so a page loaded just before the swap still works. In Docker it lives on `/data` and survives restarts. `VRCX_WEB_BUNDLE_UPDATE=0` turns the automatic check off; `update-web-bundle [--force]` runs it by hand.

---

## Running from a checkout

The server needs a Node whose bundled SQLite is 3.51.3 or later (`node -p process.versions.sqlite`; Node 24.21.0 bundles 3.53.4) and refuses to start on an older one; the repo as a whole needs Node ≥ 24.15.

```bash
pnpm run vrcx:apply              # upstream + the fork's patches, in vrcx-patched/ (README's "Building from source")
pnpm install --frozen-lockfile
pnpm run server -- info
pnpm run server -- migrate
pnpm run server -- login
```

`pnpm run server -- <command>` is the container's entrypoint. Tests: `pnpm run test:server`.

---

## Commands

- `info`: database location, schema version, logged-in user
- `migrate [--user=usr_…]`: run VRCX's migration layer
- `tables`: row counts per table
- `query "SELECT …"`: read-only query, positional rows
- `reset-activity-cache [--force]`: wipe the cached Activity/Overlap tables (they rebuild from the game log and feed). Refuses while `serve`/`pipeline` hold the write lock
- `dedupe-group-changes [--apply] [--force]`: remove duplicate `groupChange` notifications (same group and message within 10 s), for rows stored before the server became their only writer; clients no longer write them. Dry run unless `--apply`, which writes a `.pre-dedupe-<timestamp>.bak` first
- `check-update [--force] [--json]`: is there a newer upstream VRCX release, and does this fork have a matching one? Exits 1 when a sync is needed and no fork release exists; `--force` bypasses the 6 h cache
- `update-web-bundle [--force]`: install the newest web client bundle now (`--force` bypasses the 30-minute cache)
- `login` / `whoami` / `logout`: VRChat session (`logout` keeps saved credentials). `login` runs its database work on a worker thread, as `serve` does, but takes no write lock
- `pipeline`: stream VRChat pipeline events
- `setup-totp`: set the TOTP secret protecting `serve`
- `import <file>`: replace this server's database with a desktop `VRCX.sqlite3` (see [Importing a desktop database](#importing-a-desktop-database))
- `serve`: start the HTTP/WS server and the `updateLoop` daemon

Options: `--db=PATH`, `--user=ID`, `--create`, `--force`, `--apply`, `--json`, `--username=NAME`, `--endpoint=URL`, `--websocket=URL`, `--tls-cert=PATH`, `--tls-key=PATH`, `--db-backups=N`.

`--user` is only needed to create tables for an account the database has never seen; `login` does it for you.

`serve` starts without a VRChat login (with a warning): `/api/rpc` works, but `/api/sync` refuses clients until the server has signed in (below).

Clients receive the server's events on `/api/sync` (a WebSocket, signed in like `/api/rpc`): VRChat's pipeline frames and settings changes, numbered so a client that reconnects within a minute is sent what it missed. `/api/sync` refuses clients with 503 until the server has signed in to VRChat and loaded the friends list.

`GET /api/health`, signed in like `/api/rpc` (cookie or `Authorization: Bearer <token>`), reports event-loop delay over the current minute (p50, p99, max), each sync client (its id, the start of its session id, bytes waiting to be sent, time since its last pong), the replay range and how many resumes were refused for size, the database queue, client requests in flight, whether the server is signed in to VRChat and when its pipeline last sent a frame, operator warnings, and memory use. `serve` logs the same figures once a minute at `info` (`Health`). It also lists the desktops (each one's name, platform, last contact, stream, last event processed, log cursor, session, and dead letters per kind with the newest error) and the game seat: which desktop holds it and which wait.

### Device channel

Desktops send their game-log lines and game state to `serve` over four routes, each a `POST` with a JSON body:

| Route                      | Does                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/api/device/hello`        | Registers the desktop or its new stream; answers where its log replay starts and how its events are numbered |
| `/api/device/events`       | A numbered batch of events (at most 1,000), acknowledged up to the last one processed                        |
| `/api/device/release-seat` | Closes a desktop's game session, freeing the seat                                                            |
| `/api/device/forget`       | Removes a desktop from the server's list, releasing its seat first                                           |

They take a desktop's session as `Authorization: Bearer <token>` only. A request with the browser's session cookie and no such header gets 403 before its body is read, so a web page can see the desktops and the seat in `/api/health` but cannot register one, release the seat or send events. Until `serve` has restored its stores they answer 503 with `Retry-After: 5`. Limits: 16 desktops per server (a new one beyond that gets 409 until one is forgotten), and 8 places in the queue for the seat; one desktop's requests are processed one at a time.

**Game-log rows.** The server runs each line through upstream's game-log flow and stores its rows; it is the only writer of them, and pushes each to every client as it is stored. A desktop's own game-log writes are answered empty, and a client's call of one over RPC is refused. A line is acknowledged once its rows are stored, so a desktop resends anything the server did not finish, and a resent or replayed line the server has already processed is skipped. A `notification` line, and each notification the desktop reads from its logs after sign-in, goes to the game log's notification source, as on a desktop; until the server has signed in to VRChat it is answered `wait`, and stays in the desktop's outbox. The game state a session writes (`isGameNoVR`, `VRCX_lastGameSessionMs`, `VRCX_lastGameOfflineAt`) is the server's, stamped with the desktop's times; a client's write of those keys is answered ok and dropped. When a desktop relaunches VRChat after a crash, the row saying so is sent as a line of its device channel. With no session open, each line runs in the desktop's own replay context, with the server's game state left alone. That context ends each play itself: at a world change, as the game does; at a new log file or a replayed `vrc-quit`, stamped with the last line; at the game reported stopped, stamped with the desktop's time. With no session open the server writes a world join from VRChat's API, stamped with its own clock; when a desktop's log later brings the same visit, that row is deleted once the visit ends (at the next world join, a quit, a new log file or the game stopped) and clients reload their game log. An API join counts as the same visit when it is to the same location and stamped within the visit, widened by `VRCX_API_ROW_TOLERANCE_SECONDS` (default 60) on each side; any other is kept, as the record of play elsewhere. A line the server cannot process is kept 30 days as a dead letter (`/api/health`'s per-device `deadLetters`, by kind: `threw`, `storage`, or `overflow` for a line beyond the 1,000 that one second of the cursor can count), and a device whose events are refused shows why in its `fault`.

**Sessions.** The server follows each desktop's game session from what it reports: it opens when the desktop reports the game running (after its replay, so the lines before belong to the replay), is detached after a minute without contact, and closes when the desktop reports the game stopped or its replayed lines move to a new log file. `/api/health` shows each desktop's `session` (`idle`, `running` or `detached`) and the `seed`, how its instance was chosen when it last opened. While a session is open the server's game is running: its lines run in the server's current instance, and the API path writes no world join of its own. A session whose desktop has gone quiet is closed when VRChat shows the account offline, when another desktop reports its game running, or after `VRCX_SESSION_CLOSE_MINUTES` (default 10) on a phone or standalone headset; and any session is closed whose desktop reports a game VRChat has shown offline for that long. A world change while the desktop is away closes nothing. A session stored by another server version is not restored at start-up.

Lookups of unknown players that device lines cause are skipped for lines read again from the log, and bounded for live ones: `VRCX_INGEST_LOOKUPS_PER_MINUTE` (default 30) a minute, and a user VRChat reported missing is not asked for again for `VRCX_INGEST_MISSING_USER_HOURS` (default 24).

`serve` serves the web client at `/` (same-origin, no CORS): the updater-installed bundle if there is one, else `build/html-web` (from `pnpm run prod-web`, always present in the image). Without either it is API-only.

Desktop client: [`client-desktop/README.md`](../client-desktop/README.md).

## TOTP setup

`serve` is protected by a rotating 6-digit code from a 2FA app. There is no default and no recovery codes. After 10 wrong codes in 5 minutes, from any address, the code routes answer `429` with a `Retry-After` until the window has passed (`server/src/login-throttle.ts`).

**First time, in the browser (recommended).** Start `serve` with no secret: opening the web client shows a QR code and the raw secret. Scan it (or type the secret), enter the current code, and you're logged in. This works **once**: after confirmation `/api/totp/setup` and `/api/totp/confirm` refuse unconditionally, and there is no "regenerate" in the UI.

**First time, from the CLI** (before a web client exists, or scripted):

```bash
pnpm run server -- setup-totp
docker run --rm -it -v ~/vrcx-data:/data ghcr.io/wentthefox/vrcx-headless-server:main setup-totp
```

It prints the secret and an `otpauth://` URI and asks for the current code before saving. Or set `VRCX_SERVER_TOTP_SECRET` and skip enrollment.

**Resetting.** Run `setup-totp` again: CLI only, so a compromised browser session can never reset it. It overwrites the secret without asking. With neither your 2FA device nor shell access there is no recovery; with `serve` stopped, clear the secret directly and re-enroll:

```bash
sqlite3 ~/.config/VRCX/VRCX.sqlite3 "DELETE FROM configs WHERE name = 'VRCX_ServerTotpSecret'"
```

(The CLI's `query` is read-only, so it can't do this.)

## API keys (read-only external access)

Off by default. `VRCX_API_ENABLED=1` enables scope-limited API keys and a read-only `/api/v1/*` API, optionally on its own port (`VRCX_PUBLIC_API_PORT`). Guide: [`docs/external-api.md`](../docs/external-api.md).

## Signing in with an identity provider

Optional, and when it is on it **replaces** TOTP: the code field and every code route (`/api/login`, `/api/web/login`, `/api/totp/*`) go away, so the provider is the only way in. If the provider is down, take the `VRCX_OIDC_*` variables out of the environment and restart to get the code login back (the TOTP secret is untouched). Built for [Pocket ID](https://pocket-id.org) (passkeys only) but any OpenID Connect provider with discovery, PKCE and the device authorization grant (RFC 8628) works. Set `VRCX_OIDC_ISSUER`, `VRCX_OIDC_CLIENT_ID` and `VRCX_OIDC_REDIRECT_BASE` (this server's public URL, e.g. `https://vrcx.example.com`); `serve` refuses to start on a partial set. In the provider, create a **public** client (PKCE on, no secret to keep) with the callback URL `<VRCX_OIDC_REDIRECT_BASE>/api/web/oidc/callback`, device code allowed, and allowed only for the group you name in `VRCX_OIDC_GROUP` (the server also checks that group itself from the provider's userinfo).

- **Browser:** the login form shows just a "Sign in with ..." link: redirect to the provider, back to `/api/web/oidc/callback`, session cookie set exactly like the TOTP route. `state` is tied to the browser by a short-lived cookie and to the PKCE verifier held in memory.
- **Desktop app:** a single button starts a device login (the same one signs the local-mode panel in when it moves your database to this server, or joins one that has it): the app opens the provider's approval page in your browser and shows the code while it waits. The app never talks to the provider, only the server does, so the app needs no provider address, client ID or CA trust. Needs an app build that includes this (an older app still shows the code field, which the server then refuses).
- **Provider behind a private CA:** the server's own TLS is Node's, so give it the CA with `NODE_EXTRA_CA_CERTS=/path/to/root_ca.crt`.

Sessions from either flow are the same signed tokens as TOTP ones. Routes: `GET /api/oidc/config`, `GET /api/web/oidc/start`, `GET /api/web/oidc/callback`, `POST /api/oidc/device/start`, `POST /api/oidc/device/poll`; all but the first answer 404 when it's off.

## Environment

- `VRCX_DATABASE`: absolute path to `VRCX.sqlite3`
- `VRCX_DATA_DIR`: VRCX app data directory (`/data` in the container)
- `VRCX_DB_BACKUPS`: startup backups to keep (default `5`, `0` disables), see below
- `VRCX_USER_CACHE_TTL`: seconds a stored user may be served instead of asking VRChat (default 7 days)
- `VRCX_ENTITY_CACHE_FRESH_TTL`: seconds a stored world/avatar is served cache-first (default `60`)
- `AVTRDB_CONTACT`: your contact (email, Discord or URL) for avtrDB; required for avatar-database lookups, see below
- `VRCX_LOG_LEVEL`: `debug` | `info` | `warn` | `error` (default `info`)
- `VRCX_SESSION_CLOSE_MINUTES`: how long VRChat must show the account on a phone or standalone headset, or offline while a desktop reports its game running, before the server closes that desktop's session (default `10`), see "Device channel"
- `VRCX_API_ROW_TOLERANCE_SECONDS`: how far outside a desktop's logged visit a world join the server wrote from VRChat's API may be stamped and still be replaced by the log's (default `60`), see "Device channel"
- `VRCX_INGEST_LOOKUPS_PER_MINUTE`, `VRCX_INGEST_MISSING_USER_HOURS`: lookups of unknown players that live device lines may cause each minute (default `30`), and how long a user VRChat reported missing is not looked up again (default `24`), see "Device channel"
- `VRCHAT_PASSWORD`, `VRCHAT_2FA_CODE`: non-interactive `login`
- `VRCHAT_2FA_SECRET`: base32 secret of the VRChat account's authenticator, so unattended re-logins can pass a TOTP challenge
- `VRCX_SERVER_TOTP_SECRET`: base32 TOTP secret for `serve`, instead of `setup-totp`
- `VRCX_SERVER_HOST`, `VRCX_SERVER_PORT`: bind address and port (default `0.0.0.0:9000`)
- `VRCX_UPDATE_REPO`: GitHub repo (`owner/name` or URL) desktop clients and the web bundle update from (default `WentTheFox/VRCX-Headless`). The way to choose a repository: unless `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`, the repository field in clients' Settings is locked to it or the default
- `VRCX_ALLOW_CLIENT_UPDATE_REPO`: `1` lets clients choose the update repository in Settings, as before (ignored while `VRCX_UPDATE_REPO` is set). Without it, a repository stored from Settings is kept but ignored, and `serve` logs a warning naming it
- `VRCX_WEB_BUNDLE_UPDATE`: `0` disables the automatic web client update
- `GITHUB_TOKEN` (or `GH_TOKEN`): optional, raises the GitHub API limit for `check-update` and update lookups from 60 to 5000/hour
- `VRCX_SERVER_TLS_CERT`, `VRCX_SERVER_TLS_KEY`: PEM files, instead of `--tls-cert`/`--tls-key`
- `VRCX_SERVER_TRUST_PROXY`: `1` (or `--trust-proxy`) believes a reverse proxy's `X-Forwarded-Proto` and `X-Forwarded-Host`, see "Behind a reverse proxy"
- `VRCX_PUBLIC_ORIGIN`: the URL browsers use to reach the server, such as `https://vrcx.example.org`. When set, a request that carries no `Sec-Fetch-Site` (from a plain-HTTP address other than `localhost`, or an old browser) must come from exactly this origin; `serve` refuses to start on a value that is not an `http` or `https` URL. See "Behind a reverse proxy"
- `VRCX_OIDC_ISSUER`, `VRCX_OIDC_CLIENT_ID`, `VRCX_OIDC_REDIRECT_BASE`: turn on provider sign-in, which replaces the code login (all three, or none), see "Signing in with an identity provider"
- `VRCX_OIDC_GROUP`, `VRCX_OIDC_NAME`: provider group allowed in (default: anyone the provider client allows); label on the sign-in button
- `HTTPS_PROXY` (or `HTTP_PROXY`, with `NO_PROXY`): honoured with `NODE_USE_ENV_PROXY=1` (set in the image)

---

## Startup database backups

Before opening the database (and so before migrations), `serve` writes a gzip-compressed copy to `backups/` next to it (`backups/VRCX-<timestamp>.sqlite3.gz`; a custom `VRCX_DATABASE` keeps its own `backups/`). It keeps `VRCX_DB_BACKUPS` copies (`--db-backups=N` for one run): the newest ones plus one older "anchor", the newest copy at least a day older than the latest start, so a crash loop can't rotate out every copy from before the data went bad. With `1`, only the newest is kept.

- Copies use `VACUUM INTO`, which includes un-checkpointed WAL writes. If SQLite can't read the database (corruption), it falls back to compressed raw files, plus a `.sqlite3-wal.gz` sidecar when a WAL exists, and warns.
- A snapshot leaves out the request record (`rpc_request`, the replies kept so a client's repeated request runs once). A raw fallback copy of a damaged database can't, so it may still hold the replies of the last 24 hours. They never include credentials (API keys and VRChat sign-in replies are recorded without a body), but treat such a copy like the database itself.
- The write lock is taken first, so nothing writes during the copy.
- The HTTP listener starts before the copy and holds requests until the database is open, so clients wait instead of failing.
- An old copy is deleted only after the new one is on disk. Copies stay on the same volume; they are not off-machine backups.

To restore: stop the server, delete `-wal`/`-shm` (or SQLite replays the old WAL over the restored file), and decompress a snapshot:

```bash
docker compose stop
rm -f vrcx-data/VRCX.sqlite3-wal vrcx-data/VRCX.sqlite3-shm
gunzip -c vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3.gz > vrcx-data/VRCX.sqlite3
# only for a raw-copy fallback with a WAL sidecar:
test -f vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3-wal.gz &&
  gunzip -c vrcx-data/backups/VRCX-2026-12-04T19-30-00-123Z.sqlite3-wal.gz > vrcx-data/VRCX.sqlite3-wal
docker compose start
```

Outside a container, use the database's own directory instead of `vrcx-data/`.

---

## avtrDB avatar database lookups

The profile avatar tab and the avatar search use [avtrDB](https://avtrdb.com) (`api.avtrdb.com`). Its operator requires each client to identify itself with a name, a version and **reachable contact information**, and blocks clients it can't reach ([FAQ](https://avtrdb.com/faq#06_public_use)):

- Personal, non-commercial use only, unless agreed otherwise.
- The server sends `VRCX-Headless/<version> (<AVTRDB_CONTACT>)` as the User-Agent.
- Endpoints are rate-limited; don't use the image CDN without asking.
- Automated/agentic access, including from coding assistants, is prohibited unless agreed with the operator.

**Until `AVTRDB_CONTACT` is set, avatar-database lookups are disabled**: no request is sent and the lookup fails with an error naming the variable. Empty and `example.com`/`.org`/`.net` values count as unset. Other hosts, VRChat included, are unaffected.

## Using an existing VRCX install

The database is found the way the desktop app finds it:

1. `VRCX_DATABASE`
2. `VRCX_DatabaseLocation` in `VRCX.json`
3. `<appdata>/VRCX/VRCX.sqlite3`: `%APPDATA%` on Windows, `$XDG_CONFIG_HOME` (default `~/.config`) elsewhere

Cookies and saved credentials use the .NET app's format, so both can read the file.

> **Back up `VRCX.sqlite3` before pointing the server at a real install**, and never run the desktop app and the server on the same file at once. VRCX assumes it is the only writer.

`serve` and `pipeline` take an exclusive lock (`<database>.lock`, a PID file) when they open the database, so a second one on the same file refuses to start ("already running (pid N)"). `migrate` refuses to run under a live writer unless `--force`. The lock is released on a clean shutdown and cleaned up after a crash. It also works between containers sharing a volume: the holder refreshes it every 10 s, and another container's lock counts as held until it has gone 60 s without a refresh, so after a hard kill (`docker kill`, OOM, power loss) the restarted `serve` waits up to a minute. If a server finds its lock taken over (e.g. the process was suspended for over a minute), it exits non-zero rather than write alongside the new holder. Delete `<database>.lock` by hand only if you're sure nothing uses the database. An upstream desktop build knows nothing of this lock, hence the warning above.

On `docker stop` (or Ctrl-C) the server stops listening, stops the VRChat pipeline, saves the VRChat session's cookies (up to 1 s), gives queued database writes up to 5 s to finish, closes the database (terminating its worker thread after 2 more seconds) and only then releases the lock. With the 2 s it allows open connections to close, that can reach Docker's default 10 s before it kills the process, hence `stop_grace_period` in the compose example above (or `docker stop -t`); a write or `VACUUM` still running then is rolled back by SQLite when the database next opens, and the next start may wait up to 60 s for the stale lock.

## Importing a desktop database

The desktop client's "Local" status-bar entry can move its database here (`PUT /api/import`, signed in with a session token), and `import <file>` does the same from a file. Either way:

1. The file is checked (SQLite integrity, a VRCX `configs` table, a schema version this server can read) and staged next to the database as `<database>.import-pending`. A file from a newer VRCX than the server is refused: update the server first.
2. `serve` then **stops with exit code 75 and expects to be restarted**. Docker's `restart: unless-stopped` (or `on-failure`) does that; a bare `pnpm run server -- serve` has to be started again by hand. `import <file>` with no `serve` running applies the file at once.
3. On that start, before anything opens the database, the current database is backed up to `backups/` (even with `VRCX_DB_BACKUPS=0`), the server's own TOTP secret, session secret and API keys are copied into the incoming file, and the files are swapped. Signed-in clients and API keys keep working; the imported cookies and saved login let the server resume the VRChat session. VRChat may still ask for a new 2FA code from a new IP: use `login`.

The server's data is **replaced**, not merged. `VRCX_IMPORT_MAX_BYTES` caps an upload (default 4 GiB). The server must already have TOTP set up (open its web page once) so the desktop can sign in. A file you copy by hand should be closed cleanly or a `VACUUM INTO` snapshot: a `-wal` next to it is not read.

## Automatic replies

Only the server answers on your behalf: it accepts invite requests and declines friend requests as your auto-accept and auto-decline settings say, and every connected app shows the toast that says so. Apps never answer themselves, so two open apps cannot send an invite twice.

The temporary auto-accept list (Auto Change Status dialog) is kept by the server, in a config key no app can read or write directly. A restart or redeploy keeps it, and it switches itself off the number of hours after it was turned on that the dialog sets (12 by default, 1 to 72).

## Behind a reverse proxy

A browser's state-changing requests (RPC, API keys, session refresh, logout, the event stream) must come from the server's own pages (see "Security notes"). Browsers say so themselves with `Sec-Fetch-Site: same-origin`, which the server takes as final, but they send that header only to an HTTPS origin or to `localhost`. So a proxy that serves HTTPS needs no setting, whether it keeps `Host` or rewrites it, and neither does `pnpm run dev-web`'s Vite proxy on `localhost`.

Over plain HTTP at any other address (the server's LAN IP, or a plain-HTTP proxy's name), and from a browser too old to send the header, there is no `Sec-Fetch-Site`, and the request is checked by its `Origin` instead, which must equal the server's own origin. The server takes that from `VRCX_PUBLIC_ORIGIN` when set, otherwise from `X-Forwarded-Proto` and `X-Forwarded-Host` under `--trust-proxy`, otherwise from the request's scheme and `Host`. Plain-HTTP access straight to the server needs nothing. Behind a plain-HTTP proxy that rewrites `Host`, set `VRCX_PUBLIC_ORIGIN` to the public URL, or forward `X-Forwarded-Host` and `X-Forwarded-Proto` and set `--trust-proxy`; otherwise those requests fail with 403 "Cross-origin request refused". With `VRCX_PUBLIC_ORIGIN` set, a plain-HTTP browser that opens the server at another address (its LAN IP, say) is refused. The desktop client is not affected: it authenticates with a bearer token.

## Security notes

- **VRChat credentials are stored as upstream VRCX stores them**: without a primary password, `savedCredentials` holds the password in **plaintext**. Treat `VRCX.sqlite3` as a secret; it also holds the TOTP secret.
- **Saved VRChat passwords never leave the server** (`server/src/saved-credentials.ts`). Clients read `savedCredentials` with each stored password replaced by a placeholder and without cookies. A login with the placeholder is completed by the server with the stored password, sent only to that login's endpoint (the header is dropped on a redirect elsewhere). A client's write is merged into the stored copy: the placeholder keeps the stored password only while the login's username and endpoint are unchanged, so it is never sent to a new host; a typed password replaces it, as upstream does; the stored cookies are kept and the client's ignored. A login with a typed password goes to VRChat without the server's `auth` and `twoFactorAuth` cookies, as upstream clears its cookies before a login, and clicking a saved account goes without the `auth` cookie unless the server is already signed in as that account: VRChat answers from the session cookie and would ignore the password. The new session replaces the server's own, for every connected client, as a login in upstream's app does. **A signed-in client can still change which accounts and endpoints the saved logins use**, and so where the server's own session restore sends its VRChat requests: every client is the owner, so this is accepted. A database with the primary password on reads it as off: its encrypted passwords are kept but not used (clicking a saved account fails with "No saved password for this account on the server" and keeps the login), and `serve` logs a warning at start-up.
- **`serve`'s auth is TOTP**: a sniffed code is useless after its 30-second window, which matters because the common deployment is plain HTTP on a home network.
- **No TLS by default, so the session cookie has no `Secure` flag.** For TLS, put a reverse proxy in front or use `--tls-cert`/`--tls-key` (`VRCX_SERVER_TLS_CERT`/`_KEY`), which also makes the cookie `Secure`. `HttpOnly`/`SameSite=Strict` stop XSS/CSRF, not eavesdropping, so don't expose plain-HTTP `serve` beyond a network you trust. Over plain HTTP, desktop clients install updates only from `WentTheFox/VRCX-Headless`.
- **The update repository is the operator's** (`VRCX_UPDATE_REPO`). Clients cannot change it unless `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`, since it decides which installers every connected desktop runs.
- **A browser's state-changing requests must be same-origin JSON** (`server/src/request-origin.ts`). A request that carries the session cookie and no bearer token, and is not a `GET` or `HEAD`, or opens a socket, needs `Sec-Fetch-Site: same-origin` (or, where the browser sends no such header, as over plain HTTP to an address other than `localhost`, an `Origin` equal to the server's), and a body sent as `application/json`; otherwise it gets 403. This backs up the cookie's `SameSite=Strict`. `PUT /api/import` (replacing the database) and `POST /api/session/refresh` (which returns a token) take only a bearer token, so a page in the browser can do neither; the browser refreshes its session at `/api/web/session/refresh`, which never returns the token.
- **Sessions are signed tokens with a 180-day expiry** that survive a `serve` restart. Clients refresh them on every launch, so opening the app at least every 180 days keeps you logged in. Treat a leaked token like a leaked TOTP code. Logging out and refreshing revoke the old token, and the revocation is stored in the database (`revoked_session`), so it holds across restarts and a database import. A logged-out or expired session's open sync sockets are closed (code 4005); a refresh moves them to the new session, so reloading one browser tab leaves the others connected. For 30 seconds after a refresh, refreshing the old token again (a second tab opened at the same time) returns the same new token, unless that one has since logged out; logging out with the old token in that time ends the new session too. The trade-off: for those 30 seconds a copy of the old token can still fetch the new one. The window exists so tabs refreshing together, and a desktop client retrying after a lost response, keep their session instead of being sent back to the code login.
- **`/api/rpc` allows only the methods clients use** (`server/src/rpc-access.ts`): `webapi` offers `Execute` alone, and the server answers VRChat's pipeline token request itself and refuses any other client request that reaches that route (a redirect to it, another method, a variant spelling of its path), so its VRChat session token is not handed to a client. The server's own secrets and caches in `configRepository` (TOTP and session secrets, API keys, the activity cache's rule version, the seen-avatar backfill cursor) read as missing and cannot be written. The settings snapshot a client takes at start (`config.snapshot`) is read the same way: those keys are left out, and saved logins and the primary-password flag read as they do over a getter. Client writes to `VRCX_databaseVersion` and `enablePrimaryPassword` are answered ok and dropped (primary password reads as off), and logged once per key. The `db` target, the `database` facade, takes only what the database manifest (`shared/protocol/db-manifest.ts`) lets a client call: never a transaction, a migration or a table fix, nor a method classed `event` or `server`, whose rows (the feed, the friend log, notifications, the game log and their baselines) only the server commits. What it does take has its arguments checked, and the table prefix comes from a confirmed user id ([access control](../docs/architecture/access-control.md)).
- **A request id makes `/api/rpc` safe to repeat.** A client may send `X-Vrcx-Request: <uuid>` (any other form gets 400). A write, or a request to VRChat that is not a `GET`, is recorded under that id in `rpc_request` for 24 hours, so a repeat gets the first reply instead of running twice; a repeat with different arguments gets `idMismatch`, and one whose first run was cut off by a restart in the middle gets `unknownOutcome`. `request.status(id, heldFor)` tells a client that lost a reply what became of it. A request without the header runs unrecorded, as before. Start-up snapshots hold the table empty (see "Startup database backups" for the raw fallback). While the server is starting or stopping, `/api/rpc` answers 503 with `notStarted` at once (nothing ran); every other route still waits for the database.
- **A client's `Execute` fetches only `http` and `https` URLs**, checked on every redirect hop. Where it may connect is not restricted: every signed-in client is the owner, and a local translation model or a LAN avatar provider has to be reachable. If the server sits on a network its clients should not reach through it, restrict its outbound traffic there (a firewall, or a proxy with its own rules).
- **Database values a client can reach are bound parameters**, and the table prefix comes only from a user id the server confirms (its signed-in user, or the one its own VRChat session answers for).
- The container runs as the non-root `node` user and writes only to `/data`.
