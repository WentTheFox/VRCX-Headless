'use strict';
/**
 * Fork: the splash window and the server-driven desktop updater that runs
 * before the main window opens (docs/known-limitations.md has the design).
 * Moved out of `main.js` unchanged (AGENTS.md §2, invariant 7); `main.js`
 * requires it where the code used to be, and passes in what it owns through
 * `install()`.
 */
const path = require('path');
const fs = require('fs');
const { LOCAL_UPDATE_SOURCE_URL, fetchLocalUpdateInfo, installLocalUpdateInfoHandler } = require('./localUpdateSource');
const { spawn } = require('child_process');
const { app, BrowserWindow, ipcMain } = require('electron');
const { buildWindowsUpdateScript } = require('./windowsUpdateScript');
const { compareVersions } = require('./updateDownloadGuard');

/**
 * What `main.js` owns and this module uses, set by `install()`.
 *
 * @type {{
 *     getAppImagePath: () => string | undefined;
 *     getVRCXPath: () => string;
 *     rootDir: string;
 *     x11: boolean;
 *     interopApi: any;
 *     serverConnection: ReturnType<typeof import('./serverConnection').install>;
 *     scheduleForceExitFallback: () => void;
 *     assertUpdateDownload: (downloadUrl: unknown, connectionUrl: string | null | undefined) => void;
 * }}
 */
let host;

let splashWindow = null;

/**
 * Fork addition: a minimal window shown only while `checkAndInstallForkUpdate()`
 * runs, before the real window/tray exist. Found live: without any visible
 * feedback, the extra few seconds a version check (and, when an update is
 * found, a real download) adds to startup looked exactly like the app
 * failing to open at all — nothing on screen, nothing in the taskbar to
 * reassure anyone it's doing something. No Vite build needed, same
 * reasoning as `client-desktop/setup.html`.
 */
function showSplash() {
    splashWindow = new BrowserWindow({
        width: 320,
        height: 180,
        frame: false,
        resizable: false,
        center: true,
        alwaysOnTop: true,
        backgroundColor: '#1a1a1e',
        icon: path.join(host.rootDir, 'images/VRCX.png'),
        webPreferences: {
            preload: path.join(__dirname, 'splash-preload.js')
        }
    });
    splashWindow.loadFile(path.join(host.rootDir, 'client-desktop/splash.html'));
}

/**
 * @param {string} text
 */
function updateSplashStatus(text) {
    if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.send('splash-status', text);
    }
}

function closeSplash() {
    if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.close();
    }
    splashWindow = null;
}

/**
 * Fork addition: the server-driven desktop updater's real entry point.
 * Runs once, at `app.whenReady()`, *before* `createWindow()` — before any
 * window exists, before `refreshServerSession()`/auth, before the real app
 * or even `client-desktop/setup.html` loads. Originally this lived entirely
 * post-auth in the renderer (`src/stores/vrcxUpdater.js`'s
 * `checkForForkUpdate`, triggered by `src/components/HeadlessServerStatus.vue`
 * on every server-reachable edge) — found live: that meant an update could
 * force-close and relaunch the whole app while someone was mid-session
 * actually using it. Moving the check here instead means the common cases
 * (a fresh launch, or a server switch — `vrcx-switch-server` below already
 * restarts the whole process, so it re-enters this same code path) never
 * show a loaded app before updating at all; the one case this no longer
 * catches is "the connected server was updated while I stayed open,
 * without ever restarting" — accepted as a gap rather than reintroducing
 * the mid-session interrupt. `checkForForkUpdate` stays in the renderer
 * store as a manual "Retry" action in Settings for exactly that gap.
 *
 * Talks to `GET /api/update-info` directly (`server/src/http-server.ts`,
 * deliberately unauthenticated — see that route's own comment) rather than
 * the authenticated `/api/rpc` `update` target `client-desktop/shims/
 * update-service.js` uses, since there's no session (and, this early, not
 * even a renderer to hold `window.vrcxDesktopAgent`) to authenticate with
 * yet. Calls `AppApiElectron.DownloadUpdate` the same way
 * `interopApi.getDotNetObject('ProgramElectron')` is already called
 * directly from this file — no window/IPC round-trip needed for a native
 * call the main process can just make itself.
 */
/**
 * `console.log` goes nowhere visible in a packaged app (no attached
 * console) — found live (2026-08-24) after multiple silent failures in
 * `checkAndInstallForkUpdate()` left nothing to inspect afterward beyond
 * NLog's own `.NET`-side lines, which stop the moment control returns to
 * JS. Appends a timestamped line to `fork-update.log` (`getVRCXPath()`)
 * instead, mirroring `apply-update.log`'s own reasoning.
 *
 * @param {string} text
 */
function logFork(text) {
    try {
        fs.appendFileSync(path.join(host.getVRCXPath(), 'fork-update.log'), `[${new Date().toISOString()}] ${text}\n`);
    } catch {
        // Best-effort diagnostic logging only.
    }
}

/**
 * `Dotnet/Update.cs`'s `DownloadUpdate` treats a missing/empty hash as
 * "skip the check" and downloads anyway — reasonable for upstream's own
 * permanently-dormant flow, not acceptable for something that installs
 * with no confirmation click. Rather than silently falling back to "no
 * hash" whenever `digest` isn't in the expected shape, this throws — GitHub
 * could in principle change its digest algorithm (or stop populating it) at
 * some point, and a silent fallback would then look *exactly* like
 * "nothing to update," forever, with no signal anything had changed. Same
 * helper (independently, since this is plain CommonJS with no shared
 * module boundary with the Vue store) as `src/stores/vrcxUpdater.js`'s own
 * `parseSha256Digest` — the thrown error surfaces through the existing
 * `catch` around `DownloadUpdate` below as a specific, readable
 * `logFork()` line instead of a silent skip.
 *
 * @param {string | undefined} digest GitHub's `asset.digest`, expected `sha256:<64 lowercase hex chars>`
 * @param {string} assetName Only used to make the thrown message useful
 * @returns {string} The bare hex hash
 */
function parseSha256Digest(digest, assetName) {
    const match = /^sha256:([0-9a-f]{64})$/i.exec(digest ?? '');
    if (!match) {
        throw new Error(
            `Release asset ${assetName} has no verifiable sha256 digest (got ${JSON.stringify(digest ?? null)}) — GitHub's digest format may have changed`
        );
    }
    return match[1];
}

/**
 * Found live (2026-08-28): `update-release.js`'s `getUpdateInfo()` caches
 * its GitHub releases lookup server-side for 30 minutes (`CACHE_TTL_MS`) —
 * reasonable on its own, but combined with cutting several PATCH releases
 * in quick succession (this exact session), a client could connect to a
 * server whose cache was populated *between* two of those releases and get
 * confidently told the *older* one was the newest available. Reproduced
 * live: a client already on the newest release got "updated" backward to
 * the previous one purely from that timing — and since every release
 * before this fix carried the infinite-loop bug this same session already
 * found and fixed (comparing against `info.serverVersion` instead of
 * `info.release.tag`), landing back on an unfixed build reintroduced that
 * exact loop, from a client that had, until that moment, already been
 * running the fix. `targetVersion === installedVersion` alone doesn't
 * catch this — both are real version strings, just not the *same* one, and
 * nothing in the original comparison ever asked which one was newer.
 * Plain string comparison isn't safe here either once MINOR or PATCH
 * reaches double digits (`"24.10" < "24.9"` as strings, backwards from the
 * real numeric order) — this compares each dot-separated component as a
 * number instead.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative if `a` is older than `b`, positive if newer, 0 if equal
 */
const compareForkVersions = compareVersions; // one implementation, shared with the download guard's own check

/**
 * Relaunches the Linux AppImage after `Update.DownloadUpdate` has already
 * swapped the new one into place, then exits. A detached shell does the launch
 * rather than `app.relaunch()`, which only fires as a side effect of Electron's
 * own quit sequence finishing: when teardown hangs and
 * `scheduleForceExitFallback()`'s watchdog has to `SIGKILL` us, it silently
 * never happens (see `checkAndInstallForkUpdateInner()`'s comments for the live
 * finding). Shared by the pre-window updater and the Settings page's update
 * button (`app:restart` with `isUpgrade`), which used to go through
 * `restartApp()` and so just closed the app.
 */
function scheduleAppImageRelaunchAfterUpdate() {
    const relaunchDelaySeconds = 5;
    const relaunchArgs = ['--appimage-extract-and-run'];
    if (!host.x11) {
        relaunchArgs.push('--ozone-platform-hint=auto');
    }
    relaunchArgs.push('--post-update');
    const quoteForShell = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
    const relaunchCommand = [host.getAppImagePath(), ...relaunchArgs].map(quoteForShell).join(' ');
    logFork(`Scheduling relaunch of ${host.getAppImagePath()} in ${relaunchDelaySeconds}s (${relaunchArgs.join(' ')})`);
    const launcher = spawn('sh', ['-c', `sleep ${relaunchDelaySeconds}; exec ${relaunchCommand}`], {
        detached: true,
        stdio: 'ignore'
    });
    logFork(`Relaunch shell spawn returned, pid=${launcher.pid}`);
    launcher.on('error', (err) => logFork(`Relaunch shell spawn error: ${err?.message ?? err}`));
    launcher.unref();
    host.scheduleForceExitFallback();
    app.exit(0);
}

/**
 * Windows counterpart: hands the install-then-relaunch chain to a detached
 * `apply-update.vbs` (run by `wscript.exe`, no console), then exits. See `checkAndInstallForkUpdateInner()`'s
 * comments for why it is a script that ignores the installer's exit code.
 */
function scheduleWindowsInstallAfterUpdate() {
    const updateExePath = path.join(host.getVRCXPath(), 'update.exe');
    const execPathBeforeUpdate = process.execPath;
    const scriptPath = path.join(host.getVRCXPath(), 'apply-update.vbs');
    const logPath = path.join(host.getVRCXPath(), 'apply-update.log');
    const exeName = path.basename(execPathBeforeUpdate);
    const pid = process.pid;
    // Script text lives in windowsUpdateScript.js so the tests can run it against dummy exes.
    fs.writeFileSync(
        scriptPath,
        buildWindowsUpdateScript({ pid, exeName, execPath: execPathBeforeUpdate, updateExePath, logPath })
    );
    logFork(`Wrote ${scriptPath}, spawning wscript.exe`);
    const launcher = spawn('wscript.exe', ['//B', '//Nologo', scriptPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    logFork(`wscript.exe spawn returned, pid=${launcher.pid}`);
    // Fire-and-forget from here — an unhandled 'error' on this emitter
    // would otherwise crash the process we're about to exit anyway.
    launcher.on('error', (err) => logFork(`wscript.exe spawn error: ${err?.message ?? err}`));
    launcher.unref();
    logFork('Exiting now');
    app.exit(0);
}

/**
 * @returns {Promise<boolean>} True when an update was applied and this
 *   process has already called `app.exit()` to relaunch — found live
 *   (2026-08-28, Linux): `app.exit()` does not actually halt execution of
 *   the calling `app.whenReady().then(async () => {...})` chain — it
 *   schedules the process teardown, but the `await
 *   checkAndInstallForkUpdate()` line's continuation still ran
 *   `createWindow()`/`createTray()`/`installVRCX()` before that teardown
 *   completed, spinning up a full GPU-accelerated window (and the exact
 *   Wayland/DBus teardown hang `scheduleForceExitFallback()` exists for)
 *   for a process that was already on its way out. The caller checks this
 *   return value and skips the rest of startup entirely when true.
 */
async function checkAndInstallForkUpdate() {
    try {
        return await checkAndInstallForkUpdateInner();
    } catch (err) {
        logFork(`Uncaught error: ${err?.stack ?? err?.message ?? err}`);
        return false;
    }
}

async function checkAndInstallForkUpdateInner() {
    logFork('checkAndInstallForkUpdate starting');
    // Only the flag. Every build ships a `.no-updater` file to keep upstream's updater off, so
    // honouring it here would leave no install able to update itself. This check runs before any
    // window, and is what rescues a client too old for its server: keep it independent of both.
    if (process.argv.includes('--no-updater')) {
        logFork('Updates are disabled (--no-updater), skipping');
        return false;
    }
    host.serverConnection.loadServers();
    const defaultServer = host.serverConnection.getDefaultServer();
    // Local mode has no server to ask: the newest release comes straight from GitHub.
    const isLocalMode =
        !defaultServer?.url &&
        require('./desktopMode').getDesktopMode(host.interopApi.getDotNetObject('VRCXStorage')) === 'local';
    if (!defaultServer?.url && !isLocalMode) {
        logFork('No default server configured, skipping');
        return false;
    }
    const sourceUrl = isLocalMode ? LOCAL_UPDATE_SOURCE_URL : defaultServer.url;
    updateSplashStatus('Checking for updates…');
    let info;
    try {
        if (isLocalMode) {
            info = await fetchLocalUpdateInfo();
        } else {
            // A short, explicit timeout — this runs before any window exists,
            // so a hung network request here would hang the whole app's
            // startup, not just fail one check. 5s is generous for a same-
            // network health check but short enough that a genuinely
            // unreachable server doesn't noticeably delay opening the app.
            const { status, body } = await host.serverConnection.fetchJson(`${sourceUrl}/api/update-info`, {
                signal: AbortSignal.timeout(5000)
            });
            if (status !== 200 || !body?.serverVersion) {
                logFork(`Unexpected /api/update-info response: status=${status} body=${JSON.stringify(body)}`);
                return false;
            }
            info = body;
            // The sync relay's version gate starts from this answer instead of asking again.
            host.serverConnection.setServerVersion?.(sourceUrl, body.serverVersion);
        }
    } catch (err) {
        logFork(`Fork update check failed: ${err?.message ?? err}`);
        return false;
    }
    const installedVersion = app.getVersion();
    logFork(
        `Installed version ${installedVersion}, server version ${info.serverVersion}, release ${info.release ? info.release.tag : 'none'}`
    );
    if (!info.release) {
        return false;
    }
    // Found live (2026-08-28): comparing against info.serverVersion here —
    // the *connected server's own* reported version — instead of
    // info.release.tag caused an infinite update loop the instant a client
    // was ever newer than the server it happened to be talking to. That's
    // not a rare edge case: CLAUDE.md's own MINOR/PATCH split means a
    // client-only PATCH release never requires the server to be redeployed,
    // so a real, otherwise-fine server can legitimately sit on an older
    // PATCH indefinitely. getUpdateInfo() already accounts for exactly
    // this — info.release is the newest PATCH under the server's own
    // MINOR, which can be ahead of what that server itself reports — but
    // this check compared against the server's version anyway, so it never
    // agreed the client (already on that same newest PATCH) was up to date:
    // every single launch re-downloaded and reinstalled the identical
    // already-installed build, forever. `vrcxUpdater.js`'s renderer-side
    // equivalent (`checkForForkUpdate`) already compares against
    // `info.release.tag` for this exact reason — this brings the two back
    // in sync instead of leaving this one path with the older, wrong logic.
    const targetVersion = info.release.tag.replace(/^v/, '');
    if (targetVersion === installedVersion) {
        return false;
    }
    if (compareForkVersions(targetVersion, installedVersion) < 0) {
        logFork(
            `Offered release ${targetVersion} is older than installed ${installedVersion} — likely a stale server-side release-list cache, refusing to downgrade`
        );
        return false;
    }
    // Suffix selection mirrors getForkAssetOfInterest's own doc comment in
    // src/stores/vrcxUpdater.js, the renderer-side equivalent of this same
    // asset-selection logic (duplicated rather than shared: that file is an
    // ESM module in the upstream-shared src/** store graph, this one is
    // plain CommonJS with no module-system bridge worth building for ten
    // lines of pure logic). `appImagePath` is only ever non-empty when this
    // process was actually launched from an AppImage (set from
    // `process.env.APPIMAGE` near the top of this file) — a dev/unpackaged
    // Linux run has nothing to self-update, same reasoning as
    // `installVRCX()`'s own `if (!appImagePath) return` guard.
    const isLinuxAppImage = process.platform === 'linux' && !!host.getAppImagePath();
    let suffix;
    if (process.platform === 'win32') {
        suffix = `win-${process.arch}.exe`;
    } else if (isLinuxAppImage) {
        suffix = `${process.arch}.AppImage`;
    } else {
        logFork(
            `Fork auto-update not supported here (platform=${process.platform}, host.getAppImagePath()=${host.getAppImagePath() || 'none'}), skipping`
        );
        return false;
    }
    const asset = info.release.assets?.find((a) => a.name?.endsWith(suffix));
    if (!asset) {
        logFork(`No asset matching suffix ${suffix} in release ${info.release.tag}`);
        return false;
    }
    logFork(`Fork update available: ${installedVersion} -> ${targetVersion}, downloading ${asset.name}`);
    if (isLinuxAppImage) {
        // Dotnet/Update.cs's DownloadUpdate branches on whether Update.Init
        // has been given an AppImage path — normally set by installVRCX()
        // below, but that hasn't run yet this early (checkAndInstallForkUpdate
        // is called before createWindow()/installVRCX() in app.whenReady()).
        // Without this, DownloadUpdate would silently take the Windows
        // branch and write a useless update.exe instead of swapping the
        // AppImage in place. Static state on the .NET side, so calling it
        // again from installVRCX() later is harmless.
        host.interopApi.getDotNetObject('Update').Init(host.getAppImagePath());
    }
    updateSplashStatus(`Downloading update ${targetVersion}…`);
    const appApi = host.interopApi.getDotNetObject('AppApiElectron');
    const progressTimer = setInterval(async () => {
        try {
            const progress = await appApi.CheckUpdateProgress();
            updateSplashStatus(`Downloading update ${targetVersion}… ${progress}%`);
        } catch {
            // Best-effort UI polish only — a failed progress read doesn't
            // affect the actual download awaited below.
        }
    }, 300);
    try {
        const hashString = parseSha256Digest(asset.digest, asset.name);
        host.assertUpdateDownload(asset.downloadUrl, sourceUrl);
        await appApi.DownloadUpdate(asset.downloadUrl, hashString, asset.size);
    } catch (err) {
        logFork(`Fork update download failed: ${err?.message ?? err}`);
        return false;
    } finally {
        clearInterval(progressTimer);
    }
    logFork('Download + hash check complete');
    updateSplashStatus(isLinuxAppImage ? 'Restarting…' : 'Starting update installer…');
    if (isLinuxAppImage) {
        // Unlike Windows, there's no separate install step to schedule —
        // Update.DownloadUpdate's Linux branch already renamed the old
        // AppImage aside and moved the new download into place (plus
        // chmod +x) synchronously, before this await returned. All that's
        // left is relaunching.
        //
        // Found live (2026-08-28): the first version of this used
        // `app.relaunch({execPath: appImagePath}) + app.exit(0)`, the same
        // mechanism `restartApp()`'s Linux branch already uses for the
        // ordinary "restart VRCX" action. On a real run, `app.exit(0)`
        // turned out not to actually stop the calling `app.whenReady()`
        // chain in time — it went on to call `createWindow()` anyway (see
        // that call site's own comment), spinning up a real GPU-accelerated
        // window this early in startup hung on exit, and
        // `scheduleForceExitFallback()`'s watchdog had to SIGKILL the
        // process 3s later. `app.relaunch()`'s scheduled spawn only
        // actually happens as a side effect of Electron's *own* graceful
        // quit sequence completing — a raw SIGKILL bypasses that sequence
        // entirely, so the relaunch silently never fired: confirmed live by
        // the AppImage swap succeeding on disk but no new process ever
        // starting. Fixed two ways: the caller now skips `createWindow()`
        // entirely once this returns `true` (removing the thing that hung
        // in the first place), and the relaunch itself is spawned directly
        // here — detached, independent of how (or whether) this process's
        // own exit sequence completes — the same pattern
        // `tryRelaunchWithArgs()` above already uses for its own Wayland
        // relaunch. A bare detached spawn racing this process's own
        // teardown could still lose `requestSingleInstanceLock()` to the
        // still-alive parent, so the spawned shell sleeps first — longer
        // than `scheduleForceExitFallback()`'s own 3s kill delay, so the
        // parent is guaranteed dead (cleanly or via SIGKILL) before the
        // real relaunch attempt either way.
        //
        // Found live (2026-08-28, second pass): the relaunch args originally
        // carried only `--post-update`, on the assumption the fresh process
        // would sort out Wayland/ozone itself via its own
        // `tryRelaunchWithArgs()` call, same as a user double-clicking the
        // AppImage. It does — but that means a *second*, immediate
        // self-relaunch stacked right after this one's 5s-delayed relaunch,
        // visibly restarting the app twice for one update. Carrying the same
        // flags `tryRelaunchWithArgs()` itself would have added
        // (`--appimage-extract-and-run`, `--ozone-platform-hint=auto` unless
        // `x11`) collapses this back to a single relaunch, since the fresh
        // process's own `tryRelaunchWithArgs()` guard
        // (`args.includes('--ozone-platform-hint=auto')`) then already finds
        // itself relaunched.
        scheduleAppImageRelaunchAfterUpdate();
        return true;
    }
    // Found live (2026-08-24): letting `app.relaunch()` hand off to
    // Dotnet/Update.cs's Update.Check() (which installs the just-downloaded
    // update.exe at the top of the *next* ProgramElectron.Init(), then
    // relies on the NSIS one-click installer's own "run after finish" step
    // to bring the app back) doesn't reliably relaunch the app afterward.
    // First fix attempt — spawn the installer ourselves and await its own
    // 'exit' event before exiting — traded that bug for a different one,
    // found live immediately after: the installer's own "VRCX Headless is
    // running, press OK to close it" check raced our *own* teardown, since
    // we'd started it while our own process (spawned before `app.exit()`,
    // not after) hadn't necessarily finished dying yet — a blocking prompt,
    // not an auto-close, so "fully automatic" silently stalled on it.
    // Second fix attempt — hand the whole wait-then-install-then-relaunch
    // chain to a detached `cmd.exe` (`timeout /t 3 && "installer" &&
    // "app"`) so none of it runs from inside the exiting process — got
    // further (the installer visibly ran this time) but still never came
    // back, root-caused by inspecting `apply-update.log` (below) after the
    // fact: `&&` only proceeds on exit code 0, and this NSIS one-click
    // installer doesn't reliably return one even on a genuinely successful
    // install, so the chain silently stopped right before the relaunch
    // step, indistinguishable from the app just failing to reopen.
    //
    // Fixed by not gating on exit codes at all — a generated `.bat` (not
    // an inline `cmd /c` one-liner, both for readability and so `%errorlevel%`
    // has somewhere sane to land) runs the wait, the installer, and the
    // relaunch unconditionally in sequence, logging a timestamped line
    // after each step to `apply-update.log` in this same directory — so
    // if this *still* doesn't come back next time, the answer is a `type`
    // away instead of another guess-and-release cycle. `start "" "<app>"`
    // for the final step specifically so the batch script (and therefore
    // this whole detached process) doesn't sit there waiting for the
    // newly-relaunched app to exit before it's allowed to finish.
    scheduleWindowsInstallAfterUpdate();
    return true;
}

/**
 * @param {typeof host} hostDeps
 */
function install(hostDeps) {
    host = hostDeps;
    installLocalUpdateInfoHandler(ipcMain);
    return {
        showSplash,
        closeSplash,
        checkAndInstallForkUpdate,
        scheduleAppImageRelaunchAfterUpdate,
        scheduleWindowsInstallAfterUpdate,
        logFork
    };
}

module.exports = { install };
