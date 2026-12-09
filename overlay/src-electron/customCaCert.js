'use strict';
/**
 * Fork: trusting a CA certificate the user imported for a self-signed
 * headless server, and the connection screen's IPC handlers for importing,
 * removing and checking it. Moved out of `main.js` unchanged (AGENTS.md §2,
 * invariant 7). `customCaTrust.js` holds the pure certificate checks the
 * server tests import, which is why this Electron-side code is separate.
 */
const path = require('path');
const fs = require('fs');
const { app, dialog, ipcMain } = require('electron');

/**
 * A user-imported CA certificate for a self-signed headless server (see the
 * `vrcx-import-ca-cert`/`vrcx-remove-ca-cert` IPC handlers below) — trusting
 * it requires `NODE_EXTRA_CA_CERTS`, which Node only reads once, at process
 * bootstrap, before any of this file's own code runs. Mutating
 * `process.env` later has no effect on an already-running process, so if the
 * file exists but this process wasn't started with the matching env var
 * (either a fresh normal launch after an import, or the very first launch
 * after one), self-relaunch once with it set before anything else in this
 * process touches the network.
 *
 * Found live (2026-08-28): the comment here used to claim "the relaunched
 * child inherits `process.env`, so this becomes a no-op on the next launch"
 * — it doesn't, at least not in this Electron/Linux combination. A bare
 * `app.relaunch()` with no `env` doesn't carry the `NODE_EXTRA_CA_CERTS`
 * mutation two lines above to the new process, so the relaunched child hits
 * this exact same check again, with the same result, forever — a fast,
 * silent, resource-churning relaunch loop with no window ever created to
 * show anything went wrong, reported as "the app appears on the taskbar
 * with no window then closes." Fixed by passing `env: process.env`
 * explicitly instead of assuming Electron forwards the current process's
 * (already-mutated, in-memory) environment on its own.
 *
 * @param {string} customCaCertPath
 */
function relaunchWithCustomCaIfNeeded(customCaCertPath) {
    if (fs.existsSync(customCaCertPath) && process.env.NODE_EXTRA_CA_CERTS !== customCaCertPath) {
        process.env.NODE_EXTRA_CA_CERTS = customCaCertPath;
        app.relaunch({ args: process.argv.slice(1), env: process.env });
        app.exit(0);
    }
}

/**
 * @param {string} customCaCertPath
 * @param {() => import('electron').BrowserWindow | undefined} getMainWindow
 */
function registerCustomCaIpc(customCaCertPath, getMainWindow) {
    /**
     * Lets a user with a self-signed (but OS-trusted) headless server import its
     * CA certificate from the connection screen, instead of having to know about
     * `NODE_EXTRA_CA_CERTS` and set it in their shell/system environment
     * themselves — Node's `fetch`/`ws` TLS stack only trusts its own bundled CA
     * bundle, not the Windows/macOS/Linux trust store, so a cert that a browser
     * happily accepts still fails here (`describeFetchError` above turns it into
     * "self-signed and not yet trusted here" instead of a bare "fetch failed").
     * Takes effect
     * on the next app start (see the self-relaunch gate above `getVRCXPath()`'s
     * definition uses), which the caller is expected to trigger via the existing
     * `app:restart` handler.
     */
    ipcMain.handle('vrcx-import-ca-cert', async () => {
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openFile'],
            filters: [{ name: 'Certificates', extensions: ['pem', 'crt', 'cer'] }]
        });
        if (result.canceled || result.filePaths.length === 0) {
            return { ok: false };
        }
        let content;
        try {
            content = fs.readFileSync(result.filePaths[0], 'utf8');
        } catch (err) {
            return { ok: false, error: err.message };
        }
        if (!content.includes('BEGIN CERTIFICATE')) {
            return {
                ok: false,
                error: 'That file does not look like a PEM certificate.'
            };
        }
        fs.mkdirSync(path.dirname(customCaCertPath), { recursive: true });
        fs.writeFileSync(customCaCertPath, content, 'utf8');
        return { ok: true };
    });

    ipcMain.handle('vrcx-remove-ca-cert', () => {
        if (fs.existsSync(customCaCertPath)) {
            fs.unlinkSync(customCaCertPath);
        }
        return { ok: true };
    });

    ipcMain.handle('vrcx-get-ca-cert-status', () => {
        return { imported: fs.existsSync(customCaCertPath) };
    });
}

/**
 * Relaunches with the imported certificate trusted when needed, and registers
 * the IPC handlers. Call it first thing in `main.js`.
 *
 * @param {{ vrcxPath: string; getMainWindow: () => import('electron').BrowserWindow | undefined }} options
 * @returns {string} Where the imported certificate is kept
 */
function install({ vrcxPath, getMainWindow }) {
    const customCaCertPath = path.join(vrcxPath, 'custom-ca.pem');
    relaunchWithCustomCaIfNeeded(customCaCertPath);
    registerCustomCaIpc(customCaCertPath, getMainWindow);
    return customCaCertPath;
}

module.exports = { install };
