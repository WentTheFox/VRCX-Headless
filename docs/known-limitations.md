## 9. Known limitations

> Deliberate scope cuts, and how the fork's updaters work.

- **Single account.** `dbVars.userPrefix` names tables per VRChat account and is a global set at login. One server process serves one account.
- **Two settings stores.** `configRepository` (SQLite) lives on the server; `VRCXStorage` (`VRCX.json`) is machine-local on the desktop. The web client gets a `localStorage` stub (`client-web/shims/vrcx-storage.ts`).
- **Settings sync prompts a reload instead of applying live.** A config write from one client is relayed on `/api/stream` to the others (`server/src/config-sync.ts`; the writer is skipped via `X-Vrcx-Client`). The receiver refreshes its config cache and shows a "reload to apply" toast (`client-web/shims/config-sync.ts`), because upstream's settings stores read config once at startup. A setting can opt in to live apply with `registerLiveSetting(keyOrPattern, apply)`; none does yet. Device-local keys never sync.
- **The web client's `AppApi` is partial** (`client-web/shims/app-api.ts`): anything unimplemented throws and toasts "not available in the web client". The rest is native-only (VR overlay, Discord RPC, registry, screenshots, `CopyImageToClipboard`). `StartGame`/`StartGameFromPath` open the `vrchat://launch` deep link, so there is no install detection, launch arguments or forced VR/desktop mode. `AssetBundleManager` is stubbed as "nothing cached", since every world/avatar dialog calls it.
- **`speechSynthesis` is a stub everywhere.** The agent channel is request/response, not an audio stream.
- **One desktop agent at a time.** A second Electron client on the same server replaces the first agent connection.
- **Headless mode on the desktop is opt-in, and one-way for now.** The default is upstream's local app (`src-electron/desktopMode.js`, `VRCX_DesktopMode`). The status bar's "Local" entry moves the local database to a server once (`server/src/db-import.ts`, `src-electron/headlessTransfer.js`); there is no way back in the UI, and no merging: the import replaces the server's data (backed up first), and the server must be restarted by its supervisor to apply it. The move signs in with the server's 6-digit code, or, for a server that has replaced the code with an OpenID Connect provider (`VRCX_OIDC_*`), through the browser: the panel shows a code and a link instead of the code field, like the desktop sign-in screen does. In local mode the fork update check asks GitHub for the newest release instead of a server, and there are no fork server features (seen-avatars, the user and entity caches fall back to upstream's behaviour).
- **The desktop client never starts a server.** With none reachable it shows `client-desktop/setup.html`. Session tokens survive a `serve` restart and refresh indefinitely (`server/src/http-auth.ts`, `POST /api/session/refresh`).
- **The .NET footprint is upstream's.** `AppApiElectron`, `Discord`, `LogWatcher`, `AssetBundleManager` and `AppApiVrElectron` are real in-process .NET objects; only `SQLite`/`WebApi` were dropped. The desktop builds are `client-desktop.yaml` (build + smoke test) and `desktop-release.yaml` (§10).
- **The single-writer lock only covers the fork's own processes**, not an upstream desktop build opening the same `VRCX.sqlite3`. Don't run both.
- **Upstream's data-layer tests are thin.** One test covers ~190 repository methods; `server/test/db.test.ts` is the closest thing to a migration regression test.
- **Node version.** Root `package.json` requires Node ≥24.15; the server alone needs ≥22.5 (`node:sqlite` with `setReturnArrays`).

### The browser client on a phone

How the phone layout works is in [phone-layout.md](phone-layout.md). These stay desktop-only, or work differently on a phone:

- **Drag and drop.** Reordering the nav menu, favourites and the dashboard, and the screenshot metadata tool's drop zone (its Browse button works), need a mouse.
- **Hover-only information.** What upstream shows only in a tooltip or hover card is not reachable by tap. Context menus do open on a long press.
- **Resizing panels.** The main layout's panels, the nav menu's width and the favourites split are not offered on a phone, so a phone never changes the sizes the desktop saved.
- **Installing needs HTTPS.** A browser offers "Add to Home screen" as an app only over HTTPS or on `localhost`; over plain HTTP on a LAN address the client works as a browser tab. There is no service worker and no offline mode.
- **The status bar stays.** It takes a row above the tab bar. At phone width it keeps its left part (the server, what is playing) and drops the clocks and uptime; what does not fit is cut off at the screen's edge.
- **The theme colour is fixed.** The browser's address bar takes the dark theme's colour whatever theme is chosen.

### Upstream's self-updater is disabled

The `.no-updater` marker (`overlay/.no-updater`, at the app root once applied; bundled via `electron-builder.config.js`'s `files`) sets upstream's own `noUpdater` flag (`src-electron/main.js`). Upstream's updater checks `api0.vrcx.app`, upstream's release channel: left on, "Auto Download" would install a genuine upstream build over the fork. `noUpdater` hides its Settings section, its update checks and the General tab's "Latest Version" row. It is not repointed at this fork, because its response shape and its string version comparison are tied to that API.

### The fork updater (desktop client)

Additive; upstream's updater code is untouched. Code: `src-electron/forkUpdater.js` (main process), `src/stores/vrcxUpdaterFork.js` (Settings), `server/src/update-release.ts` (server side), `src-electron/updateDownloadGuard.js`.

- **Tracks the connected server, not "newest on GitHub".** The server and client are released together, so the client installs the highest PATCH published under the server's own `<major>.<minor>` (`getUpdateInfo()`, GitHub lookup cached 30 minutes). PATCH releases are client-only, so a server can be several PATCHes behind its MINOR's newest client.
- **Runs before any window.** `checkAndInstallForkUpdate()` runs in `app.whenReady()` before `createWindow()`, against the unauthenticated `GET /api/update-info` (nothing in it is secret), with a 5 s timeout because it blocks startup. A splash window (`client-desktop/splash.html`) shows progress. A server switch restarts the process, so it goes through the same path. Not caught: the server being updated while the client stays open. It returns `true` once it has called `app.exit()`, and startup then skips the window, tray and `installVRCX()`, since `app.exit()` does not stop the `whenReady` chain.
- **Fully automatic**, with no confirmation. A failed check or no matching release skips silently; Settings' "Fork Update" group has a manual check that reports why (the `update` RPC target).
- **Integrity fails closed.** Downloads go through upstream's `Dotnet/Update.cs` (`AppApiElectron.DownloadUpdate`), which skips verification when the hash is empty, so `parseSha256Digest` (in both `forkUpdater.js` and `vrcxUpdaterFork.js`) requires GitHub's `sha256:<64 hex>` digest and throws otherwise. `updateDownloadGuard.js` checks every `DownloadUpdate` in the main process, whoever asks: the URL must be a GitHub release download of this platform's asset, not older than the installed version, and over plain HTTP to a non-loopback server the repository must be this build's own (`WentTheFox/VRCX-Headless`). A custom update repository therefore needs an https (or loopback) server connection.
- **Logs**: `fork-update.log` (`logFork`) and, on Windows, `apply-update.log`, both in `getVRCXPath()`. A packaged app has no console, so `console.log` is useless here.
- **Windows install and relaunch** (`scheduleWindowsInstallAfterUpdate()`, script in `src-electron/windowsUpdateScript.js`): writes `apply-update.vbs` and runs it with `wscript.exe //B`, then exits. The script waits for the old PID to exit (`taskkill /F /PID` after a timeout, never `/T`, which would kill the script itself), runs the installer and waits for it and its uninstaller to finish, then relaunches the app and confirms that the main process (one without `--type=`) stays up, retrying a few times. It is VBScript because a detached console-less `cmd` hangs on `tasklist | find`/`timeout`, and an Electron-as-Node helper can't run while the installer replaces that exe. The NSIS installer's own relaunch and its exit codes are unreliable. VBScript is a deprecated Windows feature; if it is missing, the spawn error lands in `fork-update.log`.
- **Linux (AppImage)**: `Update.Init(appImagePath)` is called before downloading, so `Update.cs` swaps the AppImage in place; dev/unpackaged runs skip the update. The relaunch is a detached `sh -c 'sleep 5; exec …'` spawned before `app.exit()`: `app.relaunch()` never fires if the force-exit watchdog (3 s) has to `SIGKILL` the process. It passes `--appimage-extract-and-run`, `--ozone-platform-hint=auto` (unless X11) and `--post-update`, so the new process doesn't relaunch itself again and doesn't ask to move the AppImage to `~/Applications`.

### The server's web client bundle

`server/src/web-bundle.ts` lets PATCH releases reach browser clients without a redeploy. The server installs the newest compatible release's `VRCX-Headless-Web_<version>.tar.gz` into `<VRCX_DATA_DIR>/web-client/` (`current/`, `previous/`, `current.json`) and serves it in preference to the image's `build/html-web`, which stays the fallback. Covered by `server/test/web-bundle.test.ts`:

- Same rule as the desktop updater: only a strictly newer PATCH under the server's `<major>.<minor>`; a bundle from an earlier MINOR is replaced even with a higher PATCH.
- The `sha256:` digest is mandatory and checked before extraction.
- Strict extraction: no `..`, absolute or drive paths, backslashes, links or device nodes; size and entry caps; end-of-archive marker required; any violation refuses the bundle.
- No timer: it checks on `GET /api/update-info`, the `update` RPC and `serve` startup, reusing the 30-minute cache; `vrcx-server update-web-bundle [--force]` runs it by hand, and `VRCX_WEB_BUNDLE_UPDATE=0` turns off the automatic checks.
- A chunk missing from `current/` is served from `previous/`, so a page loaded just before the swap still works; `index.html` revalidates, hashed chunks are immutable.
- In Docker, `/data` keeps the installed bundle across restarts.
- `desktop-release.yaml`'s `build-web` job attaches the asset before the release is published (immutable releases can't gain assets later).
