# VRCX-Headless — fork architecture and upstream migration guide

This fork splits [VRCX](https://github.com/vrcx-team/VRCX) into:

- a **headless server** that owns the VRChat API connection and is the *sole writer* of `VRCX.sqlite3`
- a **client**, the existing Vue app, running in a browser or the Electron desktop shell, kept in sync across devices by a server event stream

Upstream declines UI PRs (`.github/CONTRIBUTING.md`), so **everything we diverge on is ours to maintain permanently**. This guide exists to make each upstream sync mechanical: upstream is pinned unmodified as the `vrcx/` submodule, and every fork edit to it is a labelled patch replayed on top.

**Layout:** §1–§4 and §6–§8 are here. §5 → [`patches/README.md`](patches/README.md), §9 → [`docs/known-limitations.md`](docs/known-limitations.md), §10 → [`docs/release.md`](docs/release.md). Section numbers are stable.

**Keep the README's "What this fork adds" list current.** When you add, remove or materially change a user-visible feature, setting, server capability, platform support or release behaviour, update that section of `README.md` in the same change: one short user-facing bullet in the matching sub-list. New features only, no bug fixes. It is separate from §5, whose patches record why upstream files are edited.

**About to change something? Read §2 "Invariants" first.**

---

## 1. Architecture

How the server, the browser client and the desktop client work together as built (who writes what, the channels between them, the guarantees): [`docs/architecture/`](docs/architecture/README.md).

```
                    ┌──────────────────────────────────────────┐
                    │  server/   (Node, headless)               │
                    │  ── sole owner of VRCX.sqlite3 ──         │
                    │  • SQLite in a worker thread              │
                    │  • runs src/services/database/** verbatim │
                    │  • VRChat REST  (undici + tough-cookie)   │
                    │  • VRChat pipeline WebSocket              │
                    │  • updateLoop daemon + bg coordinators    │
                    │  • HTTP RPC + sync hub (/api/sync), auth  │
                    └──────────────────────────────────────────┘
                        ▲  client channel        ▲  device channel
                        │  (RPC + state stream)  │  (events up, acknowledged)
        ┌───────────────┴──────────┐   ┌─────────┴───────────────────────┐
        │ Browser client           │   │ Desktop client (Electron)       │
        │ PLATFORM=web             │   │ PLATFORM=linux                  │
        │ no native, no SQL        │   │ + .NET sidecar: LogWatcher,     │
        │                          │   │   VR overlay, Discord, registry │
        └──────────────────────────┘   └─────────────────────────────────┘
```

### Desktop client OS support

`PLATFORM=windows` names upstream's **CefSharp** client. The fork ships only Electron: the CefSharp code (`Dotnet/Cef/**`, `Dotnet/AppApi/Cef/**`, `Dotnet/Overlay/Cef/**`, `VRCX-Cef.csproj`) stays in `vrcx/` unbuilt, and the `WINDOWS` branches in `src/**` stay, since removing them would only add patches. `PLATFORM=linux` builds the **Electron** client (`Dotnet/AppApi/Electron/**`, `Dotnet/VRCX-Electron.csproj`), which runs on Linux and Windows.

Native capabilities by OS (Electron client):

| Capability | Linux | Windows |
|---|---|---|
| Server connection, RPC, TLS/CA trust | tested | tested |
| `StartGame`/`StartGameFromPath` | tested (Steam-on-Linux paths) | tested (registry keys, `GameHandler.cs`) |
| `Folders.cs` path setup | tested | tested |
| VRChat photos folder default (`GetVRChatPhotosLocation`) | tested (Wine prefix) | implemented, untested: `<My Pictures>\VRChat` via `VrcDefaultPaths.cs` |
| `OpenFolderAndSelectItem` | tested (`xdg-open` etc.) | implemented, untested: `explorer.exe`, `WindowsNative.cs` |
| VRChat registry get/set/backup/restore (`RegistryPlayerPrefs.cs`) | tested (Wine `reg`) | implemented, untested: `Registry.CurrentUser`, `WindowsNative.cs` |
| `GetClipboard`/`CopyImageToClipboard` | tested (`xclip`) | implemented, untested: PowerShell STA, `WindowsNative.cs` |
| `TryOpenInstanceInVrc` | tested (`nsenter`+`wine`) | tested (`VRCIPC`) |
| Auto-launch apps with VRChat (`ProcessMonitor`, `AutoAppLaunchManager`) | not available (WinApi) | tested |
| VR overlay (`VRCXVRElectron.cs`) | tested in SteamVR: the native SkiaSharp renderer (`VrOverlayHost`, `VrOverlayRenderer`) draws the wrist and HMD frames in-process and uploads the shared texture through OpenGL | tested in SteamVR: the same native frames upload through the Windows GL context (`GLContextWindows.cs`, `WindowsOverlay.cs`), one texture per overlay. Not `SetOverlayRaw`: it exhausts SteamVR's shared memory at overlay frame rates. The old offscreen Electron window and its frame transport are gone |
| System monitor (`SystemMonitorElectron.cs`) | tested (`/proc`) | implemented, untested: `GetSystemTimes` |
| Discord RPC, LogWatcher, screenshots | tested | untested |

### Build flags are not OS flags

The `LINUX`/`WINDOWS` compile-time globals (`src/vite.config.js`'s `define`) name the **shell**, not the host OS. `LINUX === true` in every Electron build, including the Windows `.exe` (all built with `pnpm run prod-linux`); `WINDOWS === true` only in the unshipped CefSharp build.

Most upstream `LINUX` checks mean "the Electron shell" and are correct; don't rename them. The bug to watch for is a `LINUX`/`!isLinux` check that means **"the host OS is Linux/Windows"**: registry, autostart, Windows paths, or Windows-only apps such as XSOverlay and OVR Toolkit. On the Windows build those hide working features or show broken ones.

For host-OS checks use `src/shared/utils/hostOs.js` (`isHostWindows()`/`isHostLinux()`/`isHostMacOS()`, read at call time). A Windows-only feature is `!LINUX || isHostWindows()`, which also keeps upstream's tests that toggle `globalThis.LINUX` valid. Existing fixes are in `patches/startup-and-host-os/`.

### Who owns what

This is headless mode. The Electron client also has a **local mode** (`VRCX_DesktopMode`, `src-electron/desktopMode.js`), the default for a new install, in which it is upstream's desktop app: the machine owns `VRCX.sqlite3` and the VRChat session through the native `SQLite`/`WebApi`. The client picks one at startup (the main process passes `--vrcx-mode=` to the preload, `vrcxDesktopAgent.mode`), and the status bar's "Local" entry switches a local install to headless once, sending its database to the server (`server/src/db/import.ts`). Everything below the table about desktop clients talking to the server describes headless mode.

| Concern | Owner | Notes |
|---|---|---|
| `VRCX.sqlite3` (read + write) | **server** | .NET never opens it |
| VRChat REST API + cookie jar | **server** | Credentials never reach a client |
| VRChat pipeline WebSocket | **server** | Frames relayed to clients verbatim on `/api/sync`, numbered so a reconnect resumes |
| Polling daemon (`updateLoop`) | **server** | Runs once, not per client |
| Settings (`configRepository`) | **server** | Shared across devices; the server's own keys are hidden from clients (`server/src/rpc-access.ts`) |
| Served web client bundle | **server**, installed at runtime | `server/src/web-bundle.ts` pulls a newer PATCH's bundle from release assets and serves only a bundle of the server's own MINOR; the image's `build/html-web` is the fallback (§9) |
| Rendering, dialogs, search, dashboards | **client** | |
| Game log, VR overlay, registry, screenshots, game launch | **desktop client** | Game-log lines and game state over the device channel; outputs stay on the device. The server's native stand-ins give fixed answers (§3.7) |
| Discord RPC, automatic VRChat settings backup | **desktop client** | Driven by the desktop itself (`client-desktop/shims/update-loop.ts`); the backup is stored in the shared settings |
| `VRCXStorage` (`VRCX.json`) | **desktop client** | Machine-local (window geometry etc.) |
| Device channel (`/api/device/*`), bearer-only | **desktop client** | Game-log lines and game state, numbered and acknowledged; the server keeps the registry and the game seat (`server/src/device/`). A browser's cookie is refused. Unsent events wait in an outbox of files under VRCX's data folder, one folder per server (`client-desktop/device/`, `src-electron/deviceOutbox.js`) |
| Game state (`isGameRunning`, the current instance) | **server**, from the device channel | A desktop's open session is upstream's game running on the server, opened and closed through upstream's flows at the device's time; a session left open across a restart is restored before sign-in and its instance rebuilt from the stored rows (`server/src/device/rebuild.ts`) |
| Request record (`rpc_request`) | **server** | A repeat of an `/api/rpc` request with the same `X-Vrcx-Request` id is answered from the record instead of running twice; kept 24 hours (`server/src/http/rpc-reliability.ts`) |

**Language:** the fork's own code in `server/`, `shared/`, `client-web/`, `client-desktop/` and `scripts/` is TypeScript (`.ts`, `.mts` for the entry scripts that run outside a `"type": "module"` package). Node runs it by type stripping and Vite bundles it, so nothing emits JS: use only erasable syntax (no `enum`, `namespace` or parameter properties; `erasableSyntaxOnly` enforces it), `import type` for types, and write the `.ts` extension on relative imports of fork files. Imports of upstream's `.js` keep `.js`. Typing is deliberately loose (`strict` off); `pnpm run typecheck` runs `tsc -p .` over it in CI, and `tsc -p tsconfig.protocol.json` over `shared/protocol` with every strict flag on, since both clients and the server depend on it. `overlay/` stays JavaScript: its files are copied into upstream's tree, where Electron's main process and upstream's tooling expect `.js`.

### Repository layout

| Path | Origin | Rule |
|---|---|---|
| `vrcx/` | upstream, submodule | **Upstream at the pinned commit, never committed to.** `pnpm run vrcx:apply` builds the app there: branch `fork/patched` = the pin + `patches/`, with `overlay/` copied in. Upstream paths in this guide (`src/**`, `src-electron/**`, `Dotnet/**`) are inside it. Run `vrcx:apply` after every pull; the dev, build and test scripts refuse a stale `vrcx/`. |
| `patches/` | ours | The fork's edits to upstream files, one labelled patch per change, in topic folders (§5). The last resort: prefer an alias or an overlay file. |
| `overlay/` | ours | Fork-owned files that must sit inside upstream's tree (modules, `*.fork.test.js`, `.cs` files, icons, the desktop setup and splash pages), at the same path. |
| `.githooks/`, `scripts/git-hooks.mts` | ours | Local pre-commit / pre-push hooks that run the same checks CI does (`vrcx:stale`, format, lint, typecheck, the facade check, upstream-line format, patch queue, fixtures, C# format, then the tests on push), only the ones the staged or pushed files call for. `pnpm install` sets `core.hooksPath` to `.githooks` (`pnpm run hooks:install` does it by hand). Add a check to the `CHECKS` list there when CI gains one. |
| `scripts/vrcx-patches.mts` | ours | The patch queue: `vrcx:apply`, `export`, `bump`, `check`, `which`, `status` (root `package.json`). |
| `server/**` | ours | The headless server. Setup: `server/README.md`. |
| `server/test/harness/` | ours | Test harness: a fake VRChat, a launcher that runs the real `serve` against a scratch database, a scripted client and a headless client. Never opens a real database or reaches the internet; see its `README.md`. |
| `shared/**` | ours | Code the server and both clients load: the wire contract in `shared/protocol` (message schemas, the RPC codec, the RPC method lists the server enforces, the protocol version, the pipeline relay policy, the database manifest, the settings-key table, the device channel's schemas), and the clients' end of the sync channel in `shared/link` (connect, resume, dispatch, RPC, the row router, the settings cache, and the stand-in socket upstream's `websocket.js` is given), which reaches upstream only through actions the client shims pass in, and `shared/settings` (a setting's store fields assigned as upstream's initialiser does, on the server and on clients). Imports nothing from `vrcx/` or `server/`; `shared/protocol` imports only `zod/v4`. The resolve hook loads it as ESM. |
| `client-web/**` | ours | Browser-client shims. |
| `client-desktop/**` | ours | Desktop shims, the device reader and outbox (`client-desktop/device/`), the lightweight agent (`client-desktop/agent/`), its no-tab state host (`client-desktop/state-host/`), packaging install files (`client-desktop/packaging/`) and the server-connection gate. Build: `client-desktop/README.md`. |
| `server/src/sync/**` | ours | The sync hub behind `/api/sync`: sequence numbers, the replay buffer, per-connection flow control, the upgrade's checks and the tap on the server's VRChat pipeline. |
| `server/src/db/**` | ours | The only fork code that opens a SQLite connection (`node:sqlite`, enforced by lint outside tests): the `window.SQLite` shim, the writer worker and its gateway, `openDatabase`/`migrate`, the start-up backup, the database import and the SQLite version floor. |
| `server/src/device/**` | ours | The device channel's server end: the `/api/device/*` routes, the desktop registry and game seat, each desktop's session, and the restore of an open session after a restart. |
| `server/src/ingest/**` | ours | What the server applies from outside its own pipeline: desktops' game-log lines run through upstream's game-log flow, and VRChat answers a client fetched. |
| `server/src/commit/**` | ours | The commit gate: publishes each row the server commits, the `changed` sets, notices of what the server did on the user's behalf, and settings applied from clients' config writes. |
| `tests/fixtures/` | ours | Synthetic or anonymised recordings, such as VRChat logs for the LogWatcher test (`scripts/anonymise-vrchat-log.mts` makes them). Never real ids or names: `scripts/check-fixtures.mts` guards them in CI and the pre-commit hook. |
| `server/src/upstream/` | ours | Typed facades (`.d.ts`) of the upstream functions the fork calls, each tagged with its module and export. `server/test/contract/upstream-functions.test.ts` checks each exists. |
| `tsconfig.upstream-contract.json` | ours | The facade check (`pnpm run typecheck:upstream`): types upstream's JavaScript from its JSDoc, with `@/` mapped, and checks it against the facades. A separate project, because the root one types every upstream export as `any`. |
| `server/src/api-keys*.ts`, `public-api*.ts` | ours | Opt-in read-only external API (`VRCX_API_ENABLED`); see [`docs/external-api.md`](docs/external-api.md). |
| `docs/architecture/` | ours | How the server, as the only writer of what VRChat's events cause, keeps clients and desktops in step: the sync channel, the commit gate, the device channel, the database worker, access control and their tests. Read the part's document before changing it. |
| `docs/decisions/` | ours | One MADR record per architectural decision; an open decision gets its record when taken. |
| `.github/CODEOWNERS` | ours | Makes the `main` ruleset's code-owner review apply to everyone but the owner. |
| `AGENTS.md` (`CLAUDE.md` imports it) | ours | This file. |

---

## 2. Invariants

These keep upstream syncs cheap. Breaking one does not fail a test; it fails the *next* sync.

1. **Never edit a call site to accomplish the split.** Don't touch the ~200 `database.*`, ~540 `configRepository.*` or ~115 `AppApi.*` call sites. Replace what sits *behind* them.
2. **Prefer aliasing over editing.** Server-side substitutions go in `server/aliases.ts`; client-side ones in the Vite alias map under `PLATFORM=web`. An alias survives an upstream refactor of the importing module; a patch does not. New fork files go in `overlay/` (or a fork directory), never in a patch.
3. **Alias the smallest module that pulls in the unwanted dependency.** A stub that grows features is a fork in disguise.
4. **Keep public signatures byte-identical.** `configRepository.getString(key, default)`, the `database` method names, the `window.SQLite` contract.
5. **Additive, not subtractive.** Add a `PLATFORM=web` branch beside the `WINDOWS`/`LINUX` branches; don't restructure them.
6. **Every unavoidable upstream-file edit is a patch (§5) whose commit message records *intent***: what the fork changes for the user or the split, why (the problem it fixes, including the symptom that revealed it), and why it can't be an alias or an overlay file. Not how the code does it, which the diff shows. One patch per meaningful change; when a later change alters what a patch is for, rewrite its message rather than adding a second patch.
7. **Keep the conflict surface with upstream as small as possible, in every change.** New files, modules, tests and aliases in fork paths and `overlay/` are fine. Rewriting an upstream file wholesale is not, even with identical behaviour: converting it to another language, reformatting, renaming, moving or restructuring it. If upstream converts or restructures a file itself, take it through the sync.
   - **Formatters never touch upstream code**, even code upstream shipped unformatted. The root oxfmt and oxlint configs skip `vrcx/`; `node scripts/check-upstream-format.mts` holds only the fork's lines in `vrcx/` (what the patches add, the overlay copies) to upstream's rules; for C# use `node scripts/dotnet-format.mts`, never a bare `dotnet format`. Both run in `.github/workflows/fork-format.yaml`. `ci.yaml`'s non-blocking `format_c_sharp` job also checks the upstream C# files a patch touches (`--touched`); a patch that leaves upstream's lines unindented inside a new block goes in that script's `UNFORMATTED_BY_DESIGN`.
   - Fork tests for an upstream module go in `overlay/<dir>/<name>.fork.test.js`, beside upstream's `<name>.test.js` once applied. Upstream's test file is patched only where a fork edit breaks one of its tests.
   - Move fork logic out of upstream files into an overlay module behind a one-line hook (`patches/fork-hooks/`). When wrapping upstream code is unavoidable, prefer a shape that keeps upstream's lines where they are (an early return) over re-indenting them.

---

## 3. How the server runs upstream code unmodified

Upstream paths in §3 and §4 (`src/**`, `Dotnet/**`, …) are inside `vrcx/`; `server/`, `client-web/` and `client-desktop/` are at the repository root.

The server imports VRCX's *real* data layer. Nothing is copied or vendored.

### 3.1 Module resolution (`server/hooks.mts`)

A Node ESM `resolve` hook (registered by `server/register-hooks.mts`) emulates Vite's resolver: it tries the exact path, then `.js`/`.mjs`/`.json`/`.ts`, then `index.*`. It applies two maps: `aliases` (keyed by resolved absolute path) and `packageAliases` (keyed by bare npm specifier, matched first). The hook takes them from its registration data (`initialize`): the server registers `server/aliases.ts`, and the test harness's headless client its own set. It forces `format: 'module'` for `vrcx/src/**` (upstream's `package.json` has no `"type": "module"`), and `module-typescript` for `.ts`, so Node 24 strips the types. That handles only *erasable* syntax: an `enum`/`namespace` in upstream `.ts` is a sync task (§6.2).

Vitest never sees this hook; `server/vite-alias-plugin.ts` applies the same `server/aliases.ts` as a Vite plugin.

### 3.2 Compile-time globals (`server/src/globals.ts`)

Vite's `define` (`LINUX`, `WINDOWS`, `VERSION`, `NIGHTLY`) becomes real globals under Node, both platform flags **false**, plus `window` (§3.7).

### 3.3 The SQLite shim (`server/src/db/connection.ts`)

A behavioural port of `Dotnet/SQLite.cs` onto `node:sqlite` (`server/test/sqlite-shim.test.ts`):

| Requirement | Why | Mechanism |
|---|---|---|
| Rows are **positional arrays** | Callers index `row[0]`; object rows collapse duplicate join column names | `setReturnArrays(true)` |
| **Unknown named parameters are ignored** | System.Data.SQLite allows them; `node:sqlite` throws | `setAllowUnknownNamedParameters(true)` |
| **Error text is SQLite's own** | `handleSQLiteError` string-matches it | no wrapping |

Parameters are coerced (`undefined`→null, `boolean`→0/1, `Date`→`toJSON()`, anything else throws). PRAGMAs mirror `SQLite.cs`: `locking_mode=NORMAL`, `busy_timeout=5000`, `journal_mode=WAL`; plus `synchronous=FULL`, set explicitly although it is the build's default, so an acknowledged write survives a power loss.

`node:sqlite` runs synchronously, so `serve`, `pipeline` and `login` open the database on a writer worker thread (`server/src/db/writer-worker.ts`), and `window.SQLite` is a gateway to it (`server/src/db/gateway.ts`), whose methods return promises. A transaction belongs to the `database` facade call that issued its `BEGIN` (an `AsyncLocalStorage` scope from `scopeDatabaseCalls`, `server/src/db/scopes.ts`): its owner's statements go first, everyone else's wait until it closes, and an owner silent for 5 s while others wait is rolled back. Interactive work (pipeline frames, client requests) is posted before background work. Fork code reaches the database through `handle.sql` (the same object as `window.SQLite`) or upstream's `sqliteService`, never a connection of its own. Closing the handle writes everything queued first, unless the lock is lost (the shared fence in `server/src/db/fence.ts` fails it all at once); a worker that dies ends the process with exit code 1.

The writer adds `journal_size_limit` (64 MiB) to the pragmas above, and `serve` checkpoints the write-ahead log on timers (`server/src/db/maintenance.ts`): `PASSIVE` every 5 minutes, `TRUNCATE` every hour, skipped while a transaction is open or when it would wait more than 1 s for another connection. SQLite's own `wal_autocheckpoint` still runs. Shutdown goes in this order: close the listeners and sockets; stop what writes on its own (the pipeline, the session watchers; upstream's update loop has no stop, so from here its statements are refused with a `ShutdownError`, which the wrapped `console.error` drops); drain the gateway for at most 5 s (then fail what is held and roll back an open transaction; nothing waits once fenced); close the worker, terminating it after 2 s; then release the lock (`shutdownDatabase` in `server/src/db/database.ts`).

The short commands (`info`, `migrate`, `tables`, `query`, …) keep a direct connection on the main thread: `window.SQLite` is the shim itself (`handle.sqlite`), and statements run synchronously where they are made. `server/src/db/gateway.ts`'s header is the reference for the rules the long-running commands follow.

### 3.4 Database location (`server/src/paths.ts`)

`VRCX_DATABASE` → `VRCX_DatabaseLocation` in `VRCX.json` → `<appdata>/VRCX/VRCX.sqlite3`, as in the desktop app.

### 3.5 The WebApi shim (`server/src/shims/webapi.ts`)

A behavioural port of `Dotnet/WebApi.cs` onto `fetch` (`server/test/webapi-shim.test.ts`), consumed only by `src/services/webapi.js`:

| Requirement | Why |
|---|---|
| `Execute` returns `{Item1, Item2}` and **never throws**; failure is `Item1 === -1` | `webapi.js` reads the tuple |
| The failure value is a **string** | `webapi.js` throws `Item2`, and `$throw` in `request.js` `JSON.stringify`s non-strings (an `Error` becomes `{}`) |
| Binary responses are `data:image/png;base64,…` | `WebApi.cs` hardcodes that prefix |
| `Content-Type` on the body, a real `Referer`, User-Agent `VRCX <version>` | VRChat rate-limits generic agents |
| Redirects followed **by hand** | the cookie jar applies on every hop |

Uploads return "not supported" (no server call site needs them). Proxy: `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`.

### 3.6 Cookies (`server/src/cookies.ts`)

`tough-cookie`, persisted in **`WebApi.cs`'s exact format**: base64 JSON array of PascalCase `System.Net.Cookie` objects in one `cookies` row keyed `'default'`. The shim creates the `cookies` table itself (C# did, not the JS migrations), and forces every expiry to `DateTime.MaxValue` so sessions survive restarts.

### 3.7 Node's missing or browser-different globals

All in `server/src/globals.ts`:

| Global | Where it bites | Handling |
|---|---|---|
| `CloseEvent` | `websocket.js` reconnect | polyfill |
| `navigator.onLine` | auto-login sees "offline" forever | `true` |
| `speechSynthesis` | notification TTS | permanent stub (§9) |
| `AppApi`, `LogWatcher`, `Discord`, `AssetBundleManager` | bare globals across `src/**` | `Proxy`: answer table only (`server/src/native-answers.ts`); `GetVersion()` returns `VERSION` |
| `VRCXStorage` | desktop-owned, but read by several stores | in-memory `Map` stub |
| `document` | a few stores; `@vue/runtime-dom` feature-checks `createElement` | minimal polyfill |
| `history` | vue-router reads `history.state` once the `document` polyfill makes it think it's in a browser | polyfill (`mountHeadlessApp()` uses memory history) |
| `WebSocket` sends no `User-Agent` | Cloudflare drops the pipeline handshake (1006, endless reconnect) | wrapper adds one |
| `window` | aliasing it to `globalThis` would defeat SSR guards in `@tanstack/query-core`/`@vueuse/core` | `Proxy`; `window.X = Y` writes mirror onto `globalThis` |
| 250 ms per-address connect timeout | Without IPv6, both IPv4 addresses time out: `fetch failed (ETIMEDOUT … ENETUNREACH …)`. **Synchronous work holding the event loop for 250 ms causes the same error on a healthy network**, so read it as "was the server busy?" first | `installConnectAttemptTimeout` raises it to 2.5 s (a higher `NODE_OPTIONS` value is kept). Long main-thread jobs must yield, e.g. `server/src/seen-avatars.ts`'s batched backfill; database statements run on the writer worker and no longer hold the loop |

### 3.8 Schema version

`server/src/db/database.ts` **reads the target version out of `src/stores/vrcx.js`** with a regex. If it stops matching, it warns and falls back to 16: treat that warning as a sync task.

---

## 4. Seam table

Where the split happens; inspect these on every upstream sync. How each seam behaves is in [`docs/architecture/`](docs/architecture/README.md): the database and config rows in [commit-gate.md](docs/architecture/commit-gate.md), the pipeline in [sync-channel.md](docs/architecture/sync-channel.md), the native capabilities in [device-channel.md](docs/architecture/device-channel.md), the SQL transport in [database-worker.md](docs/architecture/database-worker.md).

| Seam | Upstream file | Server | Web client | Desktop client |
|---|---|---|---|---|
| SQL transport | `src/services/sqlite.js` (only `window.SQLite` caller) | `node:sqlite` via `server/src/db/connection.ts` | unused (DB/config are proxied) | unused |
| DB repository | `src/services/database/index.js` (~190 methods) | unmodified; the server is the only committer of the rows VRChat's events cause: the commit gate (`server/src/commit/gate.ts`) publishes each feed and game-log row it commits as a `row` message, and the sets a row cannot carry (the friend log, game-log updates) as `changed`, and the `db` target refuses a client's `event` call (`server/src/feed-dedup.ts` stays above the gate, collapsing the feed rows the server derives twice for one change, from its pipeline and from an answer a client fetched, which the server applies as itself). Every RPC call runs in a database scope of its own, and the reply of a `db`, `config` or `tempAutoAccept` call waits for every statement the call issued, the ones the method did not await included: a failed one makes the reply an error (`server/src/rpc.ts`). The database manifest (`shared/protocol/db-manifest.ts`) is the `db` target's allow-list: it classes every facade method, and a client may call only the ones it lets through (`server/src/http/rpc-db-policy.ts`). A client's `user` write (`server/src/db/user-writes.ts`) runs in one transaction of its own, upstream's own `BEGIN`/`COMMIT` becoming a savepoint inside it (`Gateway.runInTransaction`, `server/src/db/savepoint.ts`) | manifest-driven `Proxy`, `client-web/shims/database-core.ts`, in `client-web/shims/database.ts`: `read`/`user`/`maintenance` → `rpc('db', …)`, `event` methods resolve to their empty value with no request, and committed rows arrive as `row` for the row router (`shared/link/row-router.ts`) | same over IPC, `client-desktop/shims/database.ts`, chosen by `database-dispatch.ts` (local mode keeps upstream's module) |
| Config KV | `src/services/config.js` | unmodified; `server/src/db/config-versions.ts` versions each key in `config_version` and publishes a changed value once it commits; a client's write of a key in `shared/protocol/settings-keys.ts` is applied to the server's own stores (`server/src/commit/settings-apply.ts`) | settings snapshot (`config.snapshot`, `server/src/http/config-snapshot.ts`) at the first read and on each resync, then `config` messages, in `shared/link/config-cache.ts`; per-key RPC only for values over 64 KiB and `savedCredentials`, `client-web/shims/config-repository.ts`: read replies carry `{value, version}`, whole-value keys send `base`; another device's setting change is applied live (`client-web/shims/settings-live.ts`) | same, `client-desktop/shims/config.ts`, via `config-dispatch.ts` |
| VRChat HTTP | `src/services/webapi.js` (only `window.WebApi` caller) | `fetch` + tough-cookie; an answer a client fetched is applied to the server's stores too (`server/src/ingest/rest-observer.ts`), and identical concurrent `GET`s share one request | proxied via the server's `webapi` RPC target, `Execute` only, `client-web/shims/webapi-target.ts` | same, `client-desktop/shims/webapi-target.ts` |
| Pipeline WS | `src/services/websocket.js` (`handlePipeline`) | unmodified, the account's only pipeline connection; what its catch-up fetches after the pipeline reconnects or the server signs in again reaches clients as `observed` messages tagged `catchUp`, applied with alerts muted, not as a resync | `shared/link` over `/api/sync`; upstream's socket is a stand-in that never closes (`shared/link/stand-in.ts`), installed by `client-web/bootstrap.ts`. A gap it cannot resume is rebuilt quietly, signed in, by `shared/link/resync.ts` (upstream's sign-in loaders: `client-web/shims/resync-loaders.ts`) | `shared/link` with the Electron transport; `src-electron/serverConnection.js` holds the `/api/sync` socket (bearer token) and relays strings with a bounded queue. A second, direct VRChat connection would invalidate the server's session |
| Daemon | `src/stores/updateLoop.js` | VRChat-API polling runs here only | no-op, `client-web/shims/update-loop.ts` | in headless mode `client-desktop/shims/update-loop.ts` (via `update-loop-dispatch.ts`; local mode keeps upstream's loop) runs only the local checks upstream gates on `LINUX` (game/SteamVR running, `LogWatcher.GetLogLines`, `vrInit`) |
| Native globals | `src/plugins/interopApi.js` | n/a | `WEB` branch calls `installWebGlobals()` (`client-web/shims/install-globals.ts`) | Electron branch calls `installDesktopGlobals()` (`client-desktop/shims/install-globals.ts`): in headless mode RPC `WebApi`, no `SQLite`, the sync link; `LogWatcher` becomes the device reader (`client-desktop/device/reader.ts`), which hands upstream the same lines and copies them to the device outbox; in local mode nothing, upstream's lines stand; `AppApi` etc. stay native |
| Game-log lines | `src/coordinators/gameLogCoordinator.js` (`addGameLogEntry`) | `server/src/ingest/device-ingest.ts` stores their rows through the commit gate, which pushes each one as a `row`; the game-log writers are `event` in the manifest | n/a | the device reader sends them over the device channel; its game-log writes resolve empty, but the crash-relaunch row, which only it can compute, is sent as a synthetic `event` line (`client-desktop/device/forward-line.ts`) |
| Temporary auto-accept list | `src/shared/utils/tempAutoAccept.js` (fork overlay module) | its refs, driven by `server/src/features/temp-auto-accept.ts`, which keeps the list in the server-only key `VRCXHeadless_TempAutoAccept`, ends it after the `VRCXHeadless_tempAutoAcceptHours` setting and serves the `tempAutoAccept` RPC target; `handlePipelineNotification` reads it, and its replies run only here (`server/src/sync/notification-relay.ts` sends clients each handled notification) | `client-web/shims/temp-auto-accept.ts`, reloaded on connect and on `changed: tempAutoAccept` | headless mode the same over IPC, via `temp-auto-accept-dispatch.ts`; local mode keeps the overlay module and its main-process list |
| Device events → server | `Dotnet/LogWatcher.cs`, `src/coordinators/gameLogCoordinator.js` | `server/src/ingest/` runs the lines and game state as the server's game; the Current Instance snapshot (`src/stores/currentInstance.js`) is published here only, stamped with the lines' times; native calls get fixed answers (§3.7) | n/a | `client-desktop/device/` ↔ `/api/device/*` ↔ `server/src/ingest/` |

### Alias map (`server/aliases.ts`)

The `src/stores/index.js` barrel is imported for real; these pieces of its closure can't run under Node. `server/aliases.ts`'s comments are authoritative.

The test harness's headless client runs the client's store graph under Node with a fourth set, `server/test/harness/client-aliases.ts`: this map minus the server's own semantics, plus a client build's map and recording stubs for the dialogs and toasts.

| Aliased module | Replaced by | Why |
|---|---|---|
| `src/plugins/i18n.js` | `server/src/shims/i18n.ts` | Eagerly imports every locale. The shim is English-only (`en.json` + the fork's `src/localization/fork/en.json`), installed on the headless app so `useI18n()` and `i18n.global.t` translate |
| `src/plugins/index.js` | `server/src/shims/plugins-index.ts` | Re-exports raw `.vue` components and the router |
| `src/plugins/router.js` | `server/src/shims/router.ts` | Imports every view |
| `src/stores/ui.js` | `server/src/shims/ui.ts` | Dialog bookkeeping |
| `src/stores/modal.js` | `server/src/shims/modal.ts` | Dialogs resolve as declined; `otpPrompt` reads a 2FA code from stdin |
| `src/workers/activityWorkerRunner.js` | `server/src/shims/activity-worker-runner.ts` | `?worker&inline`; runs `activityEngine.js` in-process |
| `src/stores/quickSearchWorker.js` | `server/src/shims/quick-search-worker.ts` | Same; loads the real source via a `data:` URL |
| `src/localization/index.js` | `server/src/shims/localization.ts` | `import.meta.glob` |
| `src/shared/utils/appActions.js` | `server/src/shims/app-actions.ts` | UI actions (confirm, clipboard, download) |
| `src/shared/utils/base/ui.js` | `server/src/shims/base-ui.ts` | Theme/CSS DOM mutation; colour helpers reimplemented |
| `vue-sonner` *(package)* | `server/src/shims/toast.ts` | Toasts → log lines |
| `noty` *(package)* | `server/src/shims/noty.ts` | Touches `document` at load |
| `src/shared/utils/clock.js` *(fork file)* | `server/src/shims/clock.ts` | "Now" for an open self activity session is bounded by the device registry server-side (now while the seat holder is in touch, else the last contact), or a 24/7 server would count as always online |

### The store graph

Importing any background store pulls a ~630-file closure (~300 components, ~140 views) through two edges: `src/stores/settings/appearance.js` → `src/plugins/index.js` and `src/stores/avatarProvider.js` → `src/plugins/router.js`. Aliasing those two drops it to ~150 files, which is what lets the server run the real store graph.

`src/stores/gameLog/index.js` imports `src/views/GameLog/sessions/buildGameLogSessions.js`, a pure function under `views/`. Don't add a rule that rejects `views/` paths; `.dockerignore` keeps `vrcx/src/**` whole for this.

---

## 5. Patches

**[`patches/README.md`](patches/README.md)**: the fork's edits to upstream files, one labelled `git format-patch` file per change in a topic folder, applied in `patches/series` order. It explains how to change, add, reorder and resolve patches, and lists the topics. `pnpm run vrcx:which <path>` names the patches that touch an upstream file; read their messages before editing it. Patches are edited as commits in `vrcx/` and written back with `pnpm run vrcx:export`; CI's `vrcx:check` fails if `patches/` is not what `export` writes.

---

## 6. Upstream sync procedure

Upstream's default branch is **`master`**; ours is **`main`**. Once per clone, run `gh repo set-default WentTheFox/VRCX-Headless`, or `gh pr create` targets upstream.

A sync moves the pin and replays the patches onto the new upstream, on a branch, to a tagged release (a discrete, reviewable step) or to `master` HEAD:

```bash
git checkout -b sync/<tag> main            # or sync/master-<date>
git -C vrcx fetch --tags origin master && git -C vrcx tag -l 'v*' | sort -V | tail -5
OLD=$(git rev-parse HEAD:vrcx)
pnpm run vrcx:bump <tag>                   # e.g. v2026.07.18, or origin/master for master HEAD
```

`bump` stages the new gitlink (always an upstream commit, never `fork/patched`) and runs `vrcx:apply`. It stops at the first patch that no longer applies and names it: resolve it in `vrcx/` as `patches/README.md` describes, then `git -C vrcx am --continue` and `pnpm run vrcx:apply --resume`. When every patch applies, run `pnpm run vrcx:export` and commit the gitlink, `patches/` and any `overlay/` change together.

### 6.1 Where conflicts land

1. **A patch that no longer applies.** Re-apply its intent (its commit message) to upstream's new code. If upstream now does the same thing, drop the patch (`git -C vrcx am --skip`) and say so in the sync commit.
2. **An overlay file upstream now ships too.** `vrcx:apply` refuses to replace an upstream file: rename the fork's file, or move the change into a patch.
3. **`src/services/database/**` and `src/services/config.js`** have no patches; needing one means invariant 1 was broken. The one exception is `security/parameterise-user-queries`, which binds values upstream put into SQL text and changes no call site.
4. **The CefSharp client** needs nothing: it is upstream's and unbuilt.

### 6.2 Change-detection checklist

These break the split *without* a patch conflict. Check every one. Run them in `vrcx/` after the bump, with `OLD` from above: `git diff $OLD` compares the old pin with the new upstream plus the patches.

- [ ] **Schema version bumped?** `grep -n 'const databaseVersion' src/stores/vrcx.js`. Read automatically, but run the new migrations against the live DB.
- [ ] **`apply*` call added or changed?** `server/test/contract/rest-observation.test.ts` names it; put it in observed, exempt or not observed, and for an observed one check that `server/src/ingest/rest-apply.ts` still does what the call site does.
- [ ] **New or renamed `database.*` methods?** `git diff $OLD -- src/services/database/`. `server/test/db-manifest.test.ts` fails on each one until it has a class in `shared/protocol/db-manifest.ts`; a client cannot call it before then. **Renames break call sites**; new DDL needs a migration run.
- [ ] **`initUserTables` prefixing changed?** Asserted in `server/test/db.test.ts`.
- [ ] **`configRepository` signatures changed?** Breaks the client's cached shim (invariant 4).
- [ ] **`window.SQLite` contract changed?** `git diff $OLD -- Dotnet/SQLite.cs src/services/sqlite.js`; mirror it in `server/src/db/connection.ts`.
- [ ] **Vite `define` block changed?** New globals go in `server/src/globals.ts` *and* `server/vitest.config.ts`.
- [ ] **New imports in the data layer?** `grep -rn "^import" src/services/database/ src/services/config.js src/services/sqlite.js`: anything beyond `../sqlite.js`, `../database` and aliased modules needs a decision.
- [ ] **New `AppApi` methods used from stores/views?** For the server, `server/test/native-answers.test.ts` names each `AppApi`, `LogWatcher`, `Discord` or `AssetBundleManager` method the server's modules call that `server/src/native-answers.ts` does not answer: add it with its reason. For the web client, `node scripts/check-web-app-api.mts build/html-web` (CI's client bundle job) names each one the bundle calls that `client-web/shims/app-api.ts` neither answers nor lists as refused: answer it there, or add it to the script's refused list.
- [ ] **New `speechSynthesis`/`window.crypto` use** in modules the server imports.
- [ ] **Upstream restyled the "current instance" card?** `git diff $OLD -- src/components/dialogs/UserDialog/UserDialogInfoTab.vue src/components/InstanceUserList.vue src/components/InstanceInfo.vue src/components/InstanceActionBar.vue`. Port card changes into `overlay/src/components/InstanceCard.vue` (shared by the profile tab and the Current Instance page); `instanceCardDrift.test.js` fails if a sync re-inlines it. Without this, a restyle silently skips the page.
- [ ] **Upstream changed `playNoty`, `playNotyAlarm`, or how alerts reach a sink?** Re-read `patches/fork-hooks/resync-alert-mute.patch` even if it applies: a resync must raise no alerts. `server/test/contract/alert-sinks.test.ts` fails on an alarm, flash, speech or toast call outside those two functions.
- [ ] **Upstream changed the VR overlay sources?** `git diff $OLD -- src/vr/ src/stores/vr.js src/stores/notification/overlayDispatch.js src/styles/noty.css src/styles/fonts.css src/styles/flags.css` and `git diff $OLD -G'ExecuteVrOverlayFunction' -- src/`: every caller of `AppApi.ExecuteVrOverlayFunction` is an input to the overlay, and the native `.NET` overlay (`overlay/Dotnet/Overlay/Native/`, [design](docs/design/lightweight-desktop.md)) is a fork-owned port of `src/vr/Vr.vue`, `VrLocation.vue`, `vr.css` and the `window.$vr` handlers, so upstream changes there do not apply automatically. Port any changed layout, style, feed type, `playNoty` case, payload field, font/asset/locale string or new overlay function into `VrOverlayState.cs`/`VrOverlayRenderer.cs` and its tests, and add a new function to `VrOverlayState.Apply`. The VR overlay's own `Dotnet/Overlay/Electron/VRCXVRElectron.cs` changes (textures, devices, input, SteamVR calls) still come through that file's patches; check them too.
- [ ] **Upstream changed its main layout, nav menu or sidebar?** `git diff $OLD -- src/views/Layout/MainLayout.vue src/components/nav-menu/ src/components/ui/sidebar/ src/components/ui/resizable/`. The browser client's phone layout wraps `MainLayout.vue` (`overlay/src/components/mobile/`, through `client-web/aliases.ts`) and styles it by attribute and a few layout classes ([docs/phone-layout.md](docs/phone-layout.md)); `mobileSelectors.test.js` there fails on a renamed attribute or class, a moved friends panel or a changed menu shortcut. Then look at the app at phone width.
- [ ] **New `LINUX`/`isLinux` checks?** `git diff $OLD -G'\bLINUX\b' -- src/`. Decide "Electron shell" (fine) or "host OS" (needs `hostOs.js`, §1).
- [ ] **Settings table test failed?** A new setting, default or watcher: add its row in `shared/protocol/settings-keys.ts`, or its watcher decision (`server/test/contract/settings-watchers.test.ts`).
- [ ] **`handlePipeline` gained event types?** The relay-policy test (`server/test/contract/relay-policy.test.ts`) names the new type; decide raw or derived in `shared/protocol/relay-policy.ts`.
- [ ] **New `watch` on `isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded`?** `server/test/contract/login-loaders.test.ts` fails on it: decide in `client-web/shims/resync-loaders.ts` whether a resync calls its loader, covers it with another step or skips it. A resync changes none of those flags, so an undecided watcher is a loader that never reruns.
- [ ] **Device ingest's copies and type classes.** `server/test/contract/ingest-location.test.ts` hashes the upstream functions ingest copies (the location argument of `processGameLogEvent` and `updateGameLog`, and `getLastDateGameLogDatabase`); `server/test/contract/game-log-types.test.ts` fails on a `case` label of `addGameLogEntry` in neither class of `shared/protocol/game-log-types.ts`. When either fails, check the copy or class the type, and re-run the offline game-log comparison (below).
- [ ] **Game-log processing changed?** `git diff $OLD -- src/coordinators/gameLogCoordinator.js src/services/database/gameLog.js`. If so, re-run the game-log replay (`server/scripts/gamelog-replay.ts`, [`docs/decisions/0010-server-game-log-replay.md`](docs/decisions/0010-server-game-log-replay.md)) on a copy of a desktop's database: the server must still write the rows the desktop does. A new caller of `database.getGamelogDatabase` fails `server/test/contract/gamelog-database-callers.test.ts`: the server answers its own calls with no rows (`server/src/device/server-player-list.ts`), so decide whether the new caller may see none.
- [ ] **`Dotnet/WebApi.cs` changed?** The cookie format, `data:` prefix, headers and `-1` sentinel are mirrored in `server/src/shims/webapi.ts` and `server/src/cookies.ts`.
- [ ] **Aliased module gained exports, or non-erasable TypeScript?** Unit tests can't see either; a shim missing a new export kills the server at import time while every test passes. `pnpm run test:integration test/boot.integration` boots `serve` and fails on a missing module or export (`server/test/boot.integration.test.ts`). `pnpm run test:integration` also boots the headless client (`server/test/harness/client-aliases.ts`, whose stubs need the new exports too).
- [ ] **New `src/plugins/index.js`/`router.js` importers** in stores? Those aliases keep the view tree out of the server. The boot test fails when the server loads any module under `src/components/` or `src/views/` but the game-log session builder.
- [ ] **`zod` bumped upstream?** `server/package.json` follows `vrcx/package.json`'s range; `shared/protocol` imports only `zod/v4`, so a release that drops or moves that entry point is a sync task.
- [ ] **New npm dependency in the server's closure?** Add it to `server/package.json` *and* `vrcx/package.json` (a patch); `node server/scripts/check-deps.ts` catches mismatches, and the boot test fails on a package the server's closure imports that `server/package.json` does not declare, at a version other than the lockfile's, or loaded twice. Then `pnpm install` and commit `pnpm-lock.yaml`.
- [ ] **New browser global at module or store-setup scope?** Fails at import time in Node (§3.7), which fails the boot test.
- [ ] **A `database.*` method takes or returns a `Map`/`Set`, or a call passes `undefined` before another argument?** `shared/protocol/codec.ts` tags these three (`server/test/rpc-seam-contract.test.ts`). Anything else JSON loses (a `Date`, binary, class instances) needs a decision.
- [ ] **A new `${…}` in `src/services/database/` that reaches SQL text** fails `server/test/db-interpolation-contract.test.ts`: bind it in `patches/security/parameterise-user-queries.patch`, or, for a value the method escapes itself and no client can pass unchecked, add a reviewed entry. When upstream takes the patch, the sync drops it and the server's RPC argument checks stay.
- [ ] **`tryDeleteOldPrints` or its callers changed?** Re-read `patches/fork-hooks/old-print-cleanup-on-server.patch` even if it applies: an app attached to a server must refresh its prints and delete none. A reworded toast for something the server does on the user's behalf fails `server/test/contract/relayed-toasts.test.ts`; a new automatic non-`GET` a client reaches fails `server/test/contract/automatic-requests.test.ts`.
- [ ] **Row router test failed?** A new row-returning `event` method or lookup `type`: add its set or map row in `shared/protocol/row-sets.ts`.
- [ ] **Regenerate `UPSTREAM_CHANGELOG.md`** with `pnpm run upstream-changelog` (set `GITHUB_TOKEN`) and commit it with the sync, or the Change Log dialog lacks the new upstream release.
- [ ] **`Version` changed?** Nothing to do: the release planner restarts at `<new Version>.1.0` itself (§10).

### 6.3 Verify before pushing the sync

```bash
pnpm install --frozen-lockfile
pnpm run vrcx:check                      # the pin is upstream, every patch applies, patches/ is canonical
pnpm run test:server
pnpm run test:integration                # real `serve` against a fake VRChat (server/test/harness/), the boot test included
pnpm test
pnpm run typecheck:upstream             # upstream's JSDoc types against server/src/upstream/
pnpm run lint && pnpm run format:check
node scripts/check-upstream-format.mts   # the fork's lines in vrcx/
node scripts/dotnet-format.mts --check   # the fork's C# files
node scripts/coverage.mts --base=main    # overall floors, and 70% of the fork lines the change adds
dotnet test tests/dotnet/VRCX.Tests
node --import ./server/register-hooks.mts server/src/cli.ts info
```

Then against a **copy** of the real database (`VRCX.sqlite3` plus its `-wal`; it holds the VRChat session, so delete the copy afterwards):

```bash
pnpm run server -- migrate --db=<copy>    # "Already at version N" or a clean migration
pnpm run server -- tables --db=<copy>
```

Optionally diff its `sqlite_schema` against a fresh `migrate --create --user=<usr_...>`. Expect only `DEFAULT` clauses on columns upstream added with `ALTER TABLE`, and server-created tables (`cookies`, `notification_delivery`, `public_user_cache`, `entity_cache`, `revoked_session`, `rpc_request`, `config_version`, `device`, `device_dead_letter`, `device_api_location`, `seen_avatars`, `seen_avatars_meta`, `entity_cache_meta`, `discord_ids`).

---

## 7. Server usage

Full setup and Docker: **`server/README.md`**.

```bash
pnpm run server -- info                      # DB location, version, logged-in user
pnpm run server -- migrate [--user=usr_...]  # run the JS migration layer
pnpm run server -- tables                    # row counts per table
pnpm run server -- query "SELECT ..."        # read-only, positional rows
pnpm run server -- reset-activity-cache      # rebuild cached Activity/Overlap tables
pnpm run server -- dedupe-group-changes [--apply]  # duplicate groupChange rows stored before the server was their only writer (dry run by default)
pnpm run server -- login                     # VRChat login, prompts for 2FA
pnpm run server -- whoami                    # check the stored session
pnpm run server -- pipeline                  # stream VRChat events
pnpm run server -- serve                     # HTTP/WS server for clients and devices
pnpm run server -- setup-totp                # (re)issue the serve auth secret
pnpm run server -- check-update              # is upstream ahead of our last sync?
```

`login`/`whoami`/`pipeline`/`serve` can only be verified against a real account outside CI (`api.vrchat.cloud` is unreachable from CI).

`serve` and `pipeline` hold the database's write lock (`<database>.lock`), so a second one refuses to start; `login` runs its database work on a worker thread as `serve` does, but takes no lock (`server/README.md`, "Commands").

Every command but `check-update` refuses to start on a Node whose bundled SQLite is older than 3.51.3 (`server/src/db/sqlite-version.ts`).

Environment: `VRCX_DATABASE`, `VRCX_DATA_DIR`, `VRCX_LOG_LEVEL` (`debug|info|warn|error`), `VRCX_DB_BACKUPS` (startup backups to keep, default 5, `0` disables), `VRCHAT_PASSWORD`/`VRCHAT_2FA_CODE` (non-interactive login), `VRCX_SERVER_TOTP_SECRET`.

`--user` is needed only to create tables for an account the database has never seen; `login` does it automatically.

**Credentials are stored as upstream stores them, and never sent to a client (`server/src/saved-credentials.ts`):** without a primary password, `savedCredentials` holds the password in plaintext (`src/stores/auth.js`). Don't "fix" it here. Treat `VRCX.sqlite3` as a secret.

---

## 8. Status

Complete and in use: server, web client, desktop client over the device channel, TOTP auth, multi-server switcher, cross-platform desktop releases. Build history lives in git, not here. §9 lists deliberate scope cuts.

---

## 9. Known limitations

**[`docs/known-limitations.md`](docs/known-limitations.md)**: deliberate scope cuts, and the fork updater's design. Read it before touching `src-electron/forkUpdater.js`, `src/stores/vrcxUpdaterFork.js` or `server/src/update-release.ts`.

---

## 10. Releases and the container

**[`docs/release.md`](docs/release.md)**: Dockerfile, `<vrcx-date>.<minor>.<patch>` versioning (MINOR needs a server redeploy, PATCH is client-only), cutting a release, desktop artifacts and signing. Read it before touching `server/VERSION`, `server-docker.yaml` or `desktop-release.yaml`.

Versions are derived, not chosen: merge the open `release/next` PR and `release-publish.yaml` tags it and starts both release builds.
