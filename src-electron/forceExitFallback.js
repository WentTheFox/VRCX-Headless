'use strict';
/**
 * Fork: a watchdog that kills this process if `app.exit()` hangs on Linux.
 * Moved out of `main.js` unchanged (AGENTS.md §2, invariant 7).
 */
const { spawn } = require('child_process');

/**
 * `app.exit()` is documented as immediate and synchronous, but found live
 * (2026-08-23): after `vrcx-switch-server` triggered a restart, the old
 * window and tray icon were left sitting there unresponsive and no new
 * window ever appeared — `app.relaunch()`'s own relauncher helper process
 * (visible in `ps` as `--type=relauncher`) blocks waiting for this
 * process's pid to actually die, and on this Linux session it never did.
 *
 * The first fix here was a `setTimeout(() => process.exit(code), 3000)` on
 * this same process's event loop — live-verified useless (2026-08-23,
 * second pass): over a minute passed with the process still alive and the
 * timer never fired. That makes sense in hindsight: if `app.exit()`'s
 * native shutdown path (GPU process teardown, tray/DBus cleanup) blocks
 * the main thread *synchronously* in C++, the single-threaded JS event
 * loop that would run the timer callback is blocked right along with it —
 * no amount of elapsed wall-clock time makes a timer fire on a thread
 * that never returns to libuv. A signal delivered by a genuinely separate
 * OS process has no such problem: `SIGKILL` is handled by the kernel and
 * terminates the target regardless of what it's doing, blocked native
 * call included. `detached: true` + `unref()` means this watchdog outlives
 * nothing if we exit cleanly first — it's a no-op in the overwhelming
 * common case, only ever actually killing anything when `app.exit()`
 * itself has failed to. No exit-code parameter: `SIGKILL` has no concept
 * of one, the process just stops.
 *
 * Live-verified working (2026-08-23, third pass, real hardware — a
 * sandboxed/CI-only repro couldn't have caught the previous two false
 * fixes, both of which only ever ran against a stale cached AppImage
 * extraction and were never actually exercised): the watchdog now spawns
 * immediately, the process dies ~3s later exactly on schedule, and the
 * waiting relauncher proceeds. One residual rough edge, not yet fully
 * chased down: on this same hardware, the relauncher's follow-up launch
 * has been observed to crash immediately (a native crash, no window)
 * often enough to be a real pattern rather than one-off noise — plausibly
 * some GPU/shared-memory/DBus resource the killed process held not being
 * released instantly enough for the new one to acquire cleanly. Net
 * effect either way is strictly better than before: the app is never
 * permanently and silently stuck again (the old process actually exits,
 * the tray icon actually goes away), worst case is "manually reopen it"
 * instead of "kill three processes by hand from a terminal."
 */
function scheduleForceExitFallback() {
    if (process.platform !== 'linux') {
        // The DBus/tray-teardown hang this works around (see this
        // function's own doc comment above) is Linux-specific, and the
        // watchdog itself spawns `sh`, which doesn't exist on Windows.
        // Found live (2026-08-24, Windows): the `before-quit` handler below
        // calls this unconditionally on every platform, unlike its other
        // two call sites (both already gated on `process.platform ===
        // 'linux'` at their own call site) — a plain restart on Windows
        // threw "spawn sh ENOENT" as an uncaught main-process exception
        // right after a successful update download. Guarding here, once,
        // makes every call site safe regardless of whether it remembers to
        // check the platform itself.
        return;
    }
    const pid = process.pid;
    const watchdog = spawn('sh', ['-c', `sleep 3; kill -9 ${pid} 2>/dev/null`], {
        detached: true,
        stdio: 'ignore'
    });
    watchdog.unref();
}

module.exports = { scheduleForceExitFallback };
