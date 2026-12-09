/**
 * Which way this desktop client runs, fixed for the session by the main
 * process (`src-electron/desktopMode.js`, passed to the preload as
 * `--vrcx-mode=`):
 *
 * - `local`: upstream's desktop app. VRCX.sqlite3 and the VRChat session belong to this machine, through the native
 *   `SQLite`/`WebApi`.
 * - `headless`: the server owns both; this client talks to it.
 *
 * A missing agent (a test, a bare renderer) is `headless`, which is what this
 * client was before local mode existed.
 *
 * @returns {boolean}
 */
export function isLocalDesktopMode() {
    return globalThis.vrcxDesktopAgent?.mode === 'local';
}
