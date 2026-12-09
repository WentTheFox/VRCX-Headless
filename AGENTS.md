# VRCX-Headless — fork architecture and upstream migration guide

This fork splits [VRCX](https://github.com/vrcx-team/VRCX) into:

- a **headless server** that owns the VRChat API connection and is the *sole writer* of `VRCX.sqlite3`
- a **client**, the existing Vue app, running in a browser or the Electron desktop shell, kept in sync across devices by a server event stream

Upstream declines UI PRs (`.github/CONTRIBUTING.md`), so **everything we diverge on is ours to maintain permanently**. This guide exists to make each upstream merge mechanical.

**Layout:** §1–§4 and §6–§8 are here. §5 → [`docs/patch-inventory.md`](docs/patch-inventory.md), §9 → [`docs/known-limitations.md`](docs/known-limitations.md), §10 → [`docs/release.md`](docs/release.md). Section numbers are stable.

**Keep the README's "What this fork adds" list current.** When you add, remove or materially change a user-visible feature, setting, server capability, platform support or release behaviour, update that section of `README.md` in the same change: one short user-facing bullet in the matching sub-list. New features only, no bug fixes. It is separate from §5, which logs *how* upstream files were edited.

**About to change something? Read §2 "Invariants" first.**

---

## 1. Architecture

```
                    ┌──────────────────────────────────────────┐
                    │  server/   (Node, headless)               │
                    │  ── sole owner of VRCX.sqlite3 ──         │
                    │  • runs src/services/database/** verbatim │
                    │  • VRChat REST  (undici + tough-cookie)   │
                    │  • VRChat pipeline WebSocket              │
                    │  • updateLoop daemon + bg coordinators    │
                    │  • HTTP RPC + WS fan-out, TOTP auth        │
                    └──────────────────────────────────────────┘
                        ▲  client channel        ▲  agent channel
                        │  (RPC + state stream)  │  (logs up, commands down)
        ┌───────────────┴──────────┐   ┌─────────┴───────────────────────┐
        │ Browser client           │   │ Desktop client (Electron)       │
        │ PLATFORM=web             │   │ PLATFORM=linux                  │
        │ no native, no SQL        │   │ + .NET sidecar: LogWatcher,     │
        │                          │   │   VR overlay, Discord, registry │
        └──────────────────────────┘   └─────────────────────────────────┘
```

### Desktop client OS support

`PLATFORM=windows` names upstream's **CefSharp** client. The fork deleted its code (`Dotnet/Cef/**`, `Dotnet/AppApi/Cef/**`, `Dotnet/Overlay/Cef/**`, `VRCX-Cef.csproj`) and ships only Electron; the `WINDOWS` branches in `src/**` stay, since removing them would only create merge conflicts. `PLATFORM=linux` builds the **Electron** client (`Dotnet/AppApi/Electron/**`, `Dotnet/VRCX-Electron.csproj`), which runs on Linux and Windows.

Native capabilities by OS (Electron client):

| Capability | Linux | Windows |
|---|---|---|
| Server connection, RPC, agent channel, TLS/CA trust | tested | tested |
| `StartGame`/`StartGameFromPath` | tested (Steam-on-Linux paths) | tested (registry keys, `GameHandler.cs`) |
| `Folders.cs` path setup | tested | tested |
| VRChat photos folder default (`GetVRChatPhotosLocation`) | tested (Wine prefix) | implemented, untested: `<My Pictures>\VRChat` via `VrcDefaultPaths.cs` |
| `OpenFolderAndSelectItem` | tested (`xdg-open` etc.) | implemented, untested: `explorer.exe`, `WindowsNative.cs` |
| VRChat registry get/set/backup/restore (`RegistryPlayerPrefs.cs`) | tested (Wine `reg`) | implemented, untested: `Registry.CurrentUser`, `WindowsNative.cs` |
| `GetClipboard`/`CopyImageToClipboard` | tested (`xclip`) | implemented, untested: PowerShell STA, `WindowsNative.cs` |
| `TryOpenInstanceInVrc` | tested (`nsenter`+`wine`) | tested (`VRCIPC`) |
| Auto-launch apps with VRChat (`ProcessMonitor`, `AutoAppLaunchManager`) | not available (WinApi) | tested |
| VR overlay (`VRCXVRElectron.cs`) | tested (OpenGL, frames in `/dev/shm`) | tested in SteamVR: frames handed to .NET in-process (`GLContextWindows.cs`, `WindowsOverlay.cs`, `src-electron/overlayShm.js`), one texture per overlay. Not `SetOverlayRaw`: it exhausts SteamVR's shared memory at overlay frame rates. The hidden overlay window is resized to 1024x1536 after its first paint, because Windows clamps it to the work area of the main window's monitor |
| System monitor (`SystemMonitorElectron.cs`) | tested (`/proc`) | implemented, untested: `GetSystemTimes` |
| Discord RPC, LogWatcher, screenshots | tested | untested |

### Build flags are not OS flags

The `LINUX`/`WINDOWS` compile-time globals (`src/vite.config.js`'s `define`) name the **shell**, not the host OS. `LINUX === true` in every Electron build, including the Windows `.exe` (all built with `pnpm run prod-linux`); `WINDOWS === true` only in the unshipped CefSharp build.

Most upstream `LINUX` checks mean "the Electron shell" and are correct; don't rename them. The bug to watch for is a `LINUX`/`!isLinux` check that means **"the host OS is Linux/Windows"**: registry, autostart, Windows paths, or Windows-only apps such as XSOverlay and OVR Toolkit. On the Windows build those hide working features or show broken ones.

For host-OS checks use `src/shared/utils/hostOs.js` (`isHostWindows()`/`isHostLinux()`/`isHostMacOS()`, read at call time). A Windows-only feature is `!LINUX || isHostWindows()`, which also keeps upstream's tests that toggle `globalThis.LINUX` valid. Existing fixes are in §5 (startup-and-host-os).

### Who owns what

| Concern | Owner | Notes |
|---|---|---|
| `VRCX.sqlite3` (read + write) | **server** | .NET never opens it |
| VRChat REST API + cookie jar | **server** | Credentials never reach a client |
| VRChat pipeline WebSocket | **server** | Frames re-broadcast to clients verbatim |
| Polling daemon (`updateLoop`) | **server** | Runs once, not per client |
| Settings (`configRepository`) | **server** | Shared across devices; small device-local allowlist |
| Served web client bundle | **server**, installed at runtime | `server/src/web-bundle.js` pulls a newer PATCH's bundle from release assets; the image's `build/html-web` is the fallback (§9) |
| Rendering, dialogs, search, dashboards | **client** | |
| Game log, VR overlay, Discord RPC, registry, screenshots, game launch | **desktop client** | Provided to the server over the agent channel |
| `VRCXStorage` (`VRCX.json`) | **desktop client** | Machine-local (window geometry etc.) |

### Repository layout

| Path | Origin | Rule |
|---|---|---|
| `src/**`, `Dotnet/**`, `src-electron/**` | upstream | **Mirrors upstream.** Edits are a last resort and logged in §5. |
| `server/**` | ours | The headless server. Setup: `server/README.md`. |
| `client-web/**` | ours | Browser-client shims. |
| `client-desktop/**` | ours | Desktop-agent shims + server-connection gate. Build: `client-desktop/README.md`. |
| `server/src/api-keys*.js`, `public-api*.js` | ours | Opt-in read-only external API (`VRCX_API_ENABLED`); see [`docs/external-api.md`](docs/external-api.md). |
| `.github/CODEOWNERS` | ours | Makes the `main` ruleset's code-owner review apply to everyone but the owner. |
| `AGENTS.md` (`CLAUDE.md` imports it) | ours | This file. |

---

## 2. Invariants

These keep upstream merges cheap. Breaking one does not fail a test; it fails the *next* merge.

1. **Never edit a call site to accomplish the split.** Don't touch the ~200 `database.*`, ~540 `configRepository.*` or ~115 `AppApi.*` call sites. Replace what sits *behind* them.
2. **Prefer aliasing over editing.** Server-side substitutions go in `server/aliases.js`; client-side ones in the Vite alias map under `PLATFORM=web`. An alias survives an upstream refactor of the importing module; an edit does not.
3. **Alias the smallest module that pulls in the unwanted dependency.** A stub that grows features is a fork in disguise.
4. **Keep public signatures byte-identical.** `configRepository.getString(key, default)`, the `database` method names, the `window.SQLite` contract.
5. **Additive, not subtractive.** Add a `PLATFORM=web` branch beside the `WINDOWS`/`LINUX` branches; don't restructure them.
6. **Every unavoidable upstream-file edit gets an entry in §5**, with an anchor that re-finds it after upstream reformats the file. An entry records *intent*: what the fork changes for the user or the split, why (the problem it fixes, including the symptom that revealed it), and why it can't be an alias. Not how the code does it, which the diff and git history show.
7. **Keep the conflict surface with upstream as small as possible, in every change.** New files, modules, tests and aliases in fork paths are fine. Rewriting an upstream file wholesale is not, even with identical behaviour: converting it to another language, reformatting, renaming, moving or restructuring it. If upstream converts or restructures a file itself, take it through the sync.
   - **Formatters never touch upstream code**, even code upstream shipped unformatted. `.prettierignore` keeps oxfmt off upstream paths; `node scripts/check-upstream-format.mjs` holds only the fork's lines in those files to upstream's rules; for C# use `node scripts/dotnet-format.mjs`, never a bare `dotnet format`. Both run in `.github/workflows/fork-format.yaml`. Upstream's non-blocking `format_c_sharp` job checks only the C# files the fork touched (`--touched`); a fork edit that leaves upstream's lines unindented inside a new block goes in that script's `UNFORMATTED_BY_DESIGN`.
   - Fork tests for an upstream module go in `<name>.fork.test.js` beside upstream's `<name>.test.js`. Upstream's test file changes only where a fork edit breaks one of its tests.
   - Move fork logic out of upstream files into a fork module behind a one-line hook (see §5's fork-hooks). When wrapping upstream code is unavoidable, prefer a shape that keeps upstream's lines where they are (an early return) over re-indenting them.

---

## 3. How the server runs upstream code unmodified

The server imports VRCX's *real* data layer. Nothing is copied or vendored.

### 3.1 Module resolution (`server/hooks.mjs`)

A Node ESM `resolve` hook (registered by `server/register-hooks.mjs`) emulates Vite's resolver: it tries the exact path, then `.js`/`.mjs`/`.json`/`.ts`, then `index.*`. It applies two maps from `server/aliases.js`: `aliases` (keyed by resolved absolute path) and `packageAliases` (keyed by bare npm specifier, matched first). It forces `format: 'module'` for `src/**` (the root `package.json` has no `"type": "module"`), and `module-typescript` for `.ts`, so Node 24 strips the types. That handles only *erasable* syntax: an `enum`/`namespace` in upstream `.ts` is a merge task (§6.2).

Vitest never sees this hook; `server/vite-alias-plugin.js` applies the same `server/aliases.js` as a Vite plugin.

### 3.2 Compile-time globals (`server/src/globals.js`)

Vite's `define` (`LINUX`, `WINDOWS`, `VERSION`, `NIGHTLY`) becomes real globals under Node, both platform flags **false**, plus `window` (§3.7).

### 3.3 The SQLite shim (`server/src/shims/sqlite.js`)

A behavioural port of `Dotnet/SQLite.cs` onto `node:sqlite` (`server/test/sqlite-shim.test.js`):

| Requirement | Why | Mechanism |
|---|---|---|
| Rows are **positional arrays** | Callers index `row[0]`; object rows collapse duplicate join column names | `setReturnArrays(true)` |
| **Unknown named parameters are ignored** | System.Data.SQLite allows them; `node:sqlite` throws | `setAllowUnknownNamedParameters(true)` |
| **Error text is SQLite's own** | `handleSQLiteError` string-matches it | no wrapping |

Parameters are coerced (`undefined`→null, `boolean`→0/1, `Date`→`toJSON()`, anything else throws). PRAGMAs mirror `SQLite.cs`: `locking_mode=NORMAL`, `busy_timeout=5000`, `journal_mode=WAL`.

`window.SQLite` sits behind a time-slicer (`server/src/shims/sqlite-pacer.js`), because `node:sqlite` runs synchronously and an upstream loop of un-awaited writes would hold the event loop for seconds. Statements run at once until the current turn has used 50 ms, then queue and run in 50 ms slices. A transaction belongs to the `database` facade call that issued its `BEGIN` (an `AsyncLocalStorage` scope from `scopeDatabaseCalls`, installed in `server/src/db.js`): its owner's statements run uncut, everyone else's wait until it closes, and an owner silent for 5 s while others wait is rolled back. Server code holding `handle.sqlite` directly stays synchronous. `serve`, `pipeline` and `login` flush the queue (`flushPacedSQLite`) before closing.

### 3.4 Database location (`server/src/paths.js`)

`VRCX_DATABASE` → `VRCX_DatabaseLocation` in `VRCX.json` → `<appdata>/VRCX/VRCX.sqlite3`, as in the desktop app.

### 3.5 The WebApi shim (`server/src/shims/webapi.js`)

A behavioural port of `Dotnet/WebApi.cs` onto `fetch` (`server/test/webapi-shim.test.js`), consumed only by `src/services/webapi.js`:

| Requirement | Why |
|---|---|
| `Execute` returns `{Item1, Item2}` and **never throws**; failure is `Item1 === -1` | `webapi.js` reads the tuple |
| The failure value is a **string** | `webapi.js` throws `Item2`, and `$throw` in `request.js` `JSON.stringify`s non-strings (an `Error` becomes `{}`) |
| Binary responses are `data:image/png;base64,…` | `WebApi.cs` hardcodes that prefix |
| `Content-Type` on the body, a real `Referer`, User-Agent `VRCX <version>` | VRChat rate-limits generic agents |
| Redirects followed **by hand** | the cookie jar applies on every hop |

Uploads return "not supported" (no server call site needs them). Proxy: `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`.

### 3.6 Cookies (`server/src/cookies.js`)

`tough-cookie`, persisted in **`WebApi.cs`'s exact format**: base64 JSON array of PascalCase `System.Net.Cookie` objects in one `cookies` row keyed `'default'`. The shim creates the `cookies` table itself (C# did, not the JS migrations), and forces every expiry to `DateTime.MaxValue` so sessions survive restarts.

### 3.7 Node's missing or browser-different globals

All in `server/src/globals.js`:

| Global | Where it bites | Handling |
|---|---|---|
| `CloseEvent` | `websocket.js` reconnect | polyfill |
| `navigator.onLine` | auto-login sees "offline" forever | `true` |
| `speechSynthesis` | notification TTS | permanent stub (§9) |
| `AppApi`, `LogWatcher`, `Discord`, `AssetBundleManager` | bare globals across `src/**` | `Proxy`: forwards to a connected desktop agent, else a logged no-op; `GetVersion()` returns `VERSION` |
| `VRCXStorage` | desktop-owned, but read by several stores | in-memory `Map` stub |
| `document` | a few stores; `@vue/runtime-dom` feature-checks `createElement` | minimal polyfill |
| `history` | vue-router reads `history.state` once the `document` polyfill makes it think it's in a browser | polyfill (`mountHeadlessApp()` uses memory history) |
| `WebSocket` sends no `User-Agent` | Cloudflare drops the pipeline handshake (1006, endless reconnect) | wrapper adds one |
| `window` | aliasing it to `globalThis` would defeat SSR guards in `@tanstack/query-core`/`@vueuse/core` | `Proxy`; `window.X = Y` writes mirror onto `globalThis` |
| 250 ms per-address connect timeout | Without IPv6, both IPv4 addresses time out: `fetch failed (ETIMEDOUT … ENETUNREACH …)`. **Synchronous work holding the event loop for 250 ms causes the same error on a healthy network**, so read it as "was the server busy?" first | `installConnectAttemptTimeout` raises it to 2.5 s (a higher `NODE_OPTIONS` value is kept). Long jobs must yield, e.g. `server/src/seen-avatars.js`'s batched backfill |

### 3.8 Schema version

`server/src/db.js` **reads the target version out of `src/stores/vrcx.js`** with a regex. If it stops matching, it warns and falls back to 16: treat that warning as a merge task.

---

## 4. Seam table

Where the split happens; inspect these on every upstream merge.

| Seam | Upstream file | Server | Web client | Desktop client |
|---|---|---|---|---|
| SQL transport | `src/services/sqlite.js` (only `window.SQLite` caller) | `node:sqlite` via `server/src/shims/sqlite.js` | unused (DB/config are proxied) | unused |
| DB repository | `src/services/database/index.js` (~190 methods) | unmodified; `server/src/feed-dedup.js` wraps the feed writes, `addFriendLogHistory` and `groupChange` notifications with a near-duplicate check that tells the server's write from each client's (`X-Vrcx-Client`, `server/src/rpc-caller.js`) | `Proxy` → `rpc('db', …)`, `client-web/shims/database.js` | same over IPC, `client-desktop/shims/database.js` |
| Config KV | `src/services/config.js` | unmodified | RPC + write-through cache, `client-web/shims/config.js` | same, `client-desktop/shims/config.js` |
| VRChat HTTP | `src/services/webapi.js` (only `window.WebApi` caller) | `fetch` + tough-cookie | proxied via the server's `webapi` RPC target, `client-web/shims/webapi-target.js` | same, `client-desktop/shims/webapi-target.js` |
| Pipeline WS | `src/services/websocket.js` (`handlePipeline`) | unmodified, the account's only pipeline connection | `/api/stream` via an `AppDebug.websocketDomain` override (`client-web/bootstrap.js`) | `client-desktop/shims/pipeline-relay.js` swaps `window.WebSocket` for a relay; `src-electron/serverConnection.js` holds the real `/api/stream` socket (the renderer can't send its `Authorization` header). A second, direct VRChat connection would invalidate the server's session |
| Daemon | `src/stores/updateLoop.js` | VRChat-API polling runs here only | no-op, `client-web/shims/update-loop.js` | `client-desktop/shims/update-loop.js` runs only the local checks upstream gates on `LINUX` (game/SteamVR running, `LogWatcher.GetLogLines`, `vrInit`) |
| Native globals | `src/plugins/interopApi.js` | n/a | `WEB` branch calls `installWebGlobals()` (`client-web/shims/install-globals.js`) | Electron branch calls `installDesktopGlobals()` (`client-desktop/shims/install-globals.js`): RPC `WebApi`, no `SQLite`, pipeline relay; `AppApi` etc. stay native |
| Native capabilities → server | `Dotnet/AppApi/**`, `LogWatcher.cs`, `Discord.cs`, `AssetBundleManager.cs` | agent-aware `Proxy` polyfills (§3.7) | n/a | `server/src/agent.js` ↔ `/api/agent` WS ↔ `interopApi.callMethod` |

### Alias map (`server/aliases.js`)

The `src/stores/index.js` barrel is imported for real; these pieces of its closure can't run under Node. `server/aliases.js`'s comments are authoritative.

| Aliased module | Replaced by | Why |
|---|---|---|
| `src/plugins/i18n.js` | `server/src/shims/i18n.js` | Eagerly imports every locale. The shim is English-only (`en.json` + the fork's `src/localization/fork/en.json`), installed on the headless app so `useI18n()` and `i18n.global.t` translate |
| `src/plugins/index.js` | `server/src/shims/plugins-index.js` | Re-exports raw `.vue` components and the router |
| `src/plugins/router.js` | `server/src/shims/router.js` | Imports every view |
| `src/stores/ui.js` | `server/src/shims/ui.js` | Dialog bookkeeping |
| `src/stores/modal.js` | `server/src/shims/modal.js` | Dialogs resolve as declined; `otpPrompt` reads a 2FA code from stdin |
| `src/workers/activityWorkerRunner.js` | `server/src/shims/activity-worker-runner.js` | `?worker&inline`; runs `activityEngine.js` in-process |
| `src/stores/quickSearchWorker.js` | `server/src/shims/quick-search-worker.js` | Same; loads the real source via a `data:` URL |
| `src/localization/index.js` | `server/src/shims/localization.js` | `import.meta.glob` |
| `src/shared/utils/appActions.js` | `server/src/shims/app-actions.js` | UI actions (confirm, clipboard, download) |
| `src/shared/utils/base/ui.js` | `server/src/shims/base-ui.js` | Theme/CSS DOM mutation; colour helpers reimplemented |
| `vue-sonner` *(package)* | `server/src/shims/toast.js` | Toasts → log lines |
| `noty` *(package)* | `server/src/shims/noty.js` | Touches `document` at load |
| `src/shared/utils/clock.js` *(fork file)* | `server/src/shims/clock.js` | "Now" for an open self activity session is bounded by desktop-agent connectivity server-side, or a 24/7 server would count as always online |

### The store graph

Importing any background store pulls a ~630-file closure (~300 components, ~140 views) through two edges: `src/stores/settings/appearance.js` → `src/plugins/index.js` and `src/stores/avatarProvider.js` → `src/plugins/router.js`. Aliasing those two drops it to ~150 files, which is what lets the server run the real store graph.

`src/stores/gameLog/index.js` imports `src/views/GameLog/sessions/buildGameLogSessions.js`, a pure function under `views/`. Don't add a rule that rejects `views/` paths; `.dockerignore` keeps `src/**` whole for this.

---

## 5. Patch inventory

**[`docs/patch-inventory.md`](docs/patch-inventory.md)**: a path index plus one file per topic in [`docs/patch-inventory/`](docs/patch-inventory/). On a conflict, look the file up in the path index, open only the topic file(s) it names and re-apply each entry at its anchor. Before editing an upstream file, check the same index; the index explains how to add an entry.

---

## 6. Upstream sync procedure

Upstream's default branch is **`master`**; ours is **`main`**. If a checkout lacks the `upstream` remote, add it (`git remote add upstream https://github.com/vrcx-team/VRCX.git`) and **immediately run `gh repo set-default WentTheFox/VRCX-Headless`**, or `gh pr create` targets upstream.

Sync to a tagged release (a discrete, reviewable step) or to `master` HEAD, deliberately:

```bash
git fetch upstream --tags master
git checkout -b sync/<tag> main && git merge <tag>                       # e.g. v2026.07.18; list with git tag -l 'v*' | sort -V | tail -5
git checkout -b sync/master-<date> main && git merge upstream/master     # or master HEAD
```

### 6.1 Expected conflicts

1. `package.json`: keep both sides; take upstream's dependency block wholesale.
2. `.github/workflows/ci.yaml`: take upstream's jobs, keep our `on:` block.
3. Hooked files (`src/plugins/interopApi.js`, `src/vite.config.js`, …): see §5.
4. **The deleted CefSharp client** (`Dotnet/Cef/**`, `Dotnet/AppApi/Cef/**`, `Dotnet/Overlay/Cef/**`, `Dotnet/VRCX-Cef.csproj`, `build-scripts/dotnet/build-dotnet.cmd`): always resolve by deleting (`git rm -r -f <path>`), new files there included. Drop any re-added `VRCX-Cef.csproj` reference in `VRCX.slnx`, `build-scripts/build-all.ps1` or `ci.yaml`.

`src/services/database/**` and `src/services/config.js` must merge cleanly; a conflict there means invariant 1 was broken.

### 6.2 Change-detection checklist

These break the split *without* a merge conflict. Check every one.

- [ ] **Schema version bumped?** `grep -n 'const databaseVersion' src/stores/vrcx.js`. Read automatically, but run the new migrations against the live DB.
- [ ] **New or renamed `database.*` methods?** `git diff main..upstream/master -- src/services/database/`. New ones work automatically; **renames break call sites**; new DDL needs a migration run.
- [ ] **`initUserTables` prefixing changed?** Asserted in `server/test/db.test.js`.
- [ ] **`configRepository` signatures changed?** Breaks the client's cached shim (invariant 4).
- [ ] **`window.SQLite` contract changed?** `git diff main..upstream/master -- Dotnet/SQLite.cs src/services/sqlite.js`; mirror it in `server/src/shims/sqlite.js`.
- [ ] **Vite `define` block changed?** New globals go in `server/src/globals.js` *and* `server/vitest.config.js`.
- [ ] **New imports in the data layer?** `grep -rn "^import" src/services/database/ src/services/config.js src/services/sqlite.js`: anything beyond `../sqlite.js`, `../database` and aliased modules needs a decision.
- [ ] **New `AppApi` methods used from stores/views?** Need a `client-web/shims/app-api.js` entry, or the web client throws.
- [ ] **New `speechSynthesis`/`window.crypto` use** in modules the server imports.
- [ ] **Upstream restyled the "current instance" card?** `git diff main..upstream/master -- src/components/dialogs/UserDialog/UserDialogInfoTab.vue src/components/InstanceUserList.vue src/components/InstanceInfo.vue src/components/InstanceActionBar.vue`. Port card changes into `src/components/InstanceCard.vue` (shared by the profile tab and the Current Instance page); `instanceCardDrift.test.js` fails if a merge re-inlines it. Without this, a restyle silently skips the page.
- [ ] **New `LINUX`/`isLinux` checks?** `git diff main..upstream/master -G'\bLINUX\b' -- src/`. Decide "Electron shell" (fine) or "host OS" (needs `hostOs.js`, §1).
- [ ] **`handlePipeline` gained event types?** Forward them on the client stream.
- [ ] **`Dotnet/WebApi.cs` changed?** The cookie format, `data:` prefix, headers and `-1` sentinel are mirrored in `server/src/shims/webapi.js` and `server/src/cookies.js`.
- [ ] **Aliased module gained exports, or non-erasable TypeScript?** Unit tests can't see either. Boot the server: `VRCX_DATABASE=<tmp> pnpm run server -- migrate --create`, then `serve` until `Serving on` (up to ~2 minutes; set `VRCX_SERVER_PORT` if 9000 is reserved on Windows). A shim missing a new export kills the server at import time while every test passes.
- [ ] **New `src/plugins/index.js`/`router.js` importers** in stores? Those aliases keep the view tree out of the server.
- [ ] **New npm dependency in the server's closure?** Add it to `server/package.json` *and* root; `node server/scripts/check-deps.js` catches mismatches.
- [ ] **New browser global at module or store-setup scope?** Fails at import time in Node (§3.7).
- [ ] **A `database.*` method takes or returns a `Map`/`Set`, or a call passes `undefined` before another argument?** `server/src/rpc-codec.js` tags these three (`server/test/rpc-seam-contract.test.js`). Anything else JSON loses (a `Date`, binary, class instances) needs a decision.
- [ ] **Regenerate `UPSTREAM_CHANGELOG.md`** with `pnpm run upstream-changelog` (set `GITHUB_TOKEN`) and commit it with the sync, or the Change Log dialog lacks the new upstream release.
- [ ] **`Version` changed?** Nothing to do: the release planner restarts at `<new Version>.1.0` itself (§10).

### 6.3 Verify before pushing the merge

```bash
pnpm install --frozen-lockfile
pnpm run test:server
pnpm test
pnpm run lint && pnpm run format:check
node scripts/check-upstream-format.mjs   # the fork's lines in upstream files
node scripts/dotnet-format.mjs --check   # the fork's C# files
node scripts/coverage.mjs --base=main    # overall floors, and 70% of the fork lines the change adds
dotnet test tests/dotnet/VRCX.Tests
node --import ./server/register-hooks.mjs server/src/cli.js info
```

Then against a **copy** of the real database (`VRCX.sqlite3` plus its `-wal`; it holds the VRChat session, so delete the copy afterwards):

```bash
pnpm run server -- migrate --db=<copy>    # "Already at version N" or a clean migration
pnpm run server -- tables --db=<copy>
```

Optionally diff its `sqlite_schema` against a fresh `migrate --create --user=<usr_...>`. Expect only `DEFAULT` clauses on columns upstream added with `ALTER TABLE`, and server-created tables (`cookies`, `notification_delivery`, `public_user_cache`, `entity_cache`).

---

## 7. Server usage

Full setup and Docker: **`server/README.md`**.

```bash
pnpm run server -- info                      # DB location, version, logged-in user
pnpm run server -- migrate [--user=usr_...]  # run the JS migration layer
pnpm run server -- tables                    # row counts per table
pnpm run server -- query "SELECT ..."        # read-only, positional rows
pnpm run server -- reset-activity-cache      # rebuild cached Activity/Overlap tables
pnpm run server -- dedupe-group-changes [--apply]  # duplicate groupChange notifications (dry run by default)
pnpm run server -- login                     # VRChat login, prompts for 2FA
pnpm run server -- whoami                    # check the stored session
pnpm run server -- pipeline                  # stream VRChat events
pnpm run server -- serve                     # HTTP/WS server for clients + agent
pnpm run server -- setup-totp                # (re)issue the serve auth secret
pnpm run server -- check-update              # is upstream ahead of our last sync?
```

`login`/`whoami`/`pipeline`/`serve` can only be verified against a real account outside CI (`api.vrchat.cloud` is unreachable from CI).

Environment: `VRCX_DATABASE`, `VRCX_DATA_DIR`, `VRCX_LOG_LEVEL` (`debug|info|warn|error`), `VRCX_DB_BACKUPS` (startup backups to keep, default 5, `0` disables), `VRCHAT_PASSWORD`/`VRCHAT_2FA_CODE` (non-interactive login), `VRCX_SERVER_TOTP_SECRET`.

`--user` is needed only to create tables for an account the database has never seen; `login` does it automatically.

**Credentials are stored as upstream stores them:** without a primary password, `savedCredentials` holds the password in plaintext (`src/stores/auth.js`). Don't "fix" it here. Treat `VRCX.sqlite3` as a secret.

---

## 8. Status

Complete and in use: server, web client, desktop client as native agent, TOTP auth, multi-server switcher, cross-platform desktop releases. Build history lives in git, not here. §9 lists deliberate scope cuts.

---

## 9. Known limitations

**[`docs/known-limitations.md`](docs/known-limitations.md)**: deliberate scope cuts, and the fork updater's design. Read it before touching `src-electron/forkUpdater.js`, `src/stores/vrcxUpdaterFork.js` or `server/src/update-release.js`.

---

## 10. Releases and the container

**[`docs/release.md`](docs/release.md)**: Dockerfile, `<vrcx-date>.<minor>.<patch>` versioning (MINOR needs a server redeploy, PATCH is client-only), cutting a release, desktop artifacts and signing. Read it before touching `server/VERSION`, `server-docker.yaml` or `desktop-release.yaml`.

Versions are derived, not chosen: merge the open `release/next` PR and `release-publish.yaml` tags it and starts both release builds.
