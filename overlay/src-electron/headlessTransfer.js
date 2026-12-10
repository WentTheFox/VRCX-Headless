/**
 * Main-process half of the switch from local mode to headless mode (the
 * "Switch to headless server" panel in `HeadlessServerStatus.vue`):
 *
 * - `vrcx-mode-transfer`: move this machine's database to a server. A consistent snapshot of VRCX.sqlite3 is streamed to
 *   the server's `PUT /api/import` (`server/src/db/import.ts`), then the app relaunches in headless mode. The server
 *   restarts to apply it, so the new session waits for it (`sessionRetry.js`).
 * - `vrcx-mode-use-server`: join a server that already has its data (a second machine) without sending anything. The
 *   local database is left alone.
 *
 * Both sign in with a 6-digit code, or with the server's identity provider when that has replaced the code
 * (`vrcx-mode-oidc-start` / `-poll`, a device login).
 *
 * Neither goes through `serverConnection.js`'s `connectToServer`: that opens
 * the server session and loads the app, and this install is still local.
 *
 * The window is replaced by `client-desktop/transfer.html` for the duration so
 * nothing writes to the database being copied. Its state lives here, because
 * the page that started it is gone by then.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const { ipcMain } = require('electron');

const { getDesktopMode, setDesktopMode } = require('./desktopMode');

/**
 * @typedef {{
 *     phase: 'idle' | 'snapshot' | 'upload' | 'waiting' | 'error';
 *     sent: number;
 *     total: number;
 *     error: string | null;
 * }} TransferState
 */

/** @type {TransferState} */
let state = { phase: 'idle', sent: 0, total: 0, error: null };

/** @type {any} */
let host;
/** @type {any} */
let serverConnection;

/**
 * @param {Partial<TransferState>} patch
 */
function setState(patch) {
    state = { ...state, ...patch };
    const win = host.getMainWindow();
    if (win && !win.isDestroyed()) {
        win.webContents.send('vrcx-transfer-progress', state);
    }
}

/**
 * @param {string} file
 * @returns {Promise<string>}
 */
function sha256File(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file)
            .on('data', (chunk) => hash.update(chunk))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject);
    });
}

/**
 * Streams `file` to the server. Uses Node's http(s) rather than `fetch` so the
 * body is a plain file stream with a known length and progress is exact.
 *
 * @param {{ url: string; token: string }} login
 * @param {string} file
 * @param {string} sha256
 * @param {number} size
 * @returns {Promise<{ status: number; body: any }>}
 */
function uploadFile(login, file, sha256, size) {
    return new Promise((resolve, reject) => {
        const target = new URL(`${login.url}/api/import`);
        const transport = target.protocol === 'https:' ? https : http;
        const request = transport.request(target, {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${login.token}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': size,
                'X-Vrcx-Sha256': sha256
            }
        });
        request.setTimeout(0);
        request.on('error', reject);
        request.on('response', (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                let body = null;
                try {
                    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch {
                    // A proxy's own error page: no usable body.
                }
                resolve({ status: response.statusCode ?? 0, body });
            });
        });

        let sent = 0;
        let lastReport = 0;
        const source = fs.createReadStream(file);
        source.on('data', (chunk) => {
            sent += chunk.length;
            const now = Date.now();
            if (now - lastReport > 250) {
                lastReport = now;
                setState({ phase: 'upload', sent });
            }
        });
        source.on('error', (err) => request.destroy(err));
        source.pipe(request);
    });
}

/**
 * @param {{ url: string; token: string }} login
 */
async function runTransfer(login) {
    const snapshot = path.join(os.tmpdir(), `vrcx-transfer-${process.pid}-${Date.now()}.sqlite3`);
    try {
        setState({ phase: 'snapshot', sent: 0, total: 0, error: null });
        // Persist the VRChat session first: the server resumes it from the
        // `cookies` row, and a cookie only in memory would force a new login.
        await host.callDotNetMethodChecked('WebApi', 'SaveCookies', []);
        // One consistent, WAL-free copy (VACUUM INTO reads through the WAL).
        // The parameters are a Map: node-api-dotnet will not turn a plain object into the
        // `IDictionary` SQLite.ExecuteNonQuery takes ("JSValue cannot be casted to JSMap").
        await host.callDotNetMethodChecked('SQLite', 'ExecuteNonQuery', [
            `VACUUM INTO '${snapshot.replaceAll("'", "''")}'`,
            new Map()
        ]);
        const size = fs.statSync(snapshot).size;
        const sha256 = await sha256File(snapshot);

        setState({ phase: 'upload', sent: 0, total: size });
        const response = await uploadFile(login, snapshot, sha256, size);
        if (response.status !== 200 || !response.body?.ok) {
            throw new Error(response.body?.error ?? `The server answered ${response.status}.`);
        }

        // From here the server is the owner; remember it and become its client.
        serverConnection.upsertServer(login.url, login.token, { isDefault: true });
        setDesktopMode(host.getVRCXStorage(), 'headless');
        setState({ phase: 'waiting', sent: size });
        host.restartApp();
    } catch (err) {
        setState({ phase: 'error', error: err instanceof Error ? err.message : String(err) });
    } finally {
        fs.rmSync(snapshot, { force: true });
    }
}

/**
 * Why a move to a server cannot start now, or null when it can.
 *
 * @param {'transfer' | 'use-server'} action
 * @returns {{ ok: false; error: string } | null}
 */
function refusal(action) {
    if (getDesktopMode(host.getVRCXStorage()) !== 'local') {
        return { ok: false, error: 'Already in headless mode.' };
    }
    if (action === 'transfer' && (state.phase === 'snapshot' || state.phase === 'upload')) {
        return { ok: false, error: 'A transfer is already running.' };
    }
    return null;
}

/**
 * Send this computer's database to the server `login` is for.
 *
 * @param {{ url: string; token: string }} login
 */
function beginTransfer(login) {
    state = { phase: 'snapshot', sent: 0, total: 0, error: null };
    host.getMainWindow().loadFile(path.join(host.rootDir, 'client-desktop/transfer.html'));
    // Not awaited: the page that asked is replaced; transfer.html follows `vrcx-transfer-state`.
    void runTransfer(login);
}

/**
 * Become a client of a server that already has the data; nothing is sent.
 *
 * @param {{ url: string; token: string }} login
 */
function joinServer(login) {
    serverConnection.upsertServer(login.url, login.token, { isDefault: true });
    setDesktopMode(host.getVRCXStorage(), 'headless');
    host.restartApp();
}

/**
 * @param {typeof host} hostDeps `getMainWindow`, `getVRCXStorage`, `loadRealApp`, `restartApp`,
 *   `callDotNetMethodChecked`, `rootDir`
 * @param {any} connection The object `serverConnection.install()` returned
 */
function install(hostDeps, connection) {
    host = hostDeps;
    serverConnection = connection;

    // With a 6-digit code (a server that uses TOTP).
    ipcMain.handle('vrcx-mode-transfer', async (_event, url, code) => {
        const refused = refusal('transfer');
        if (refused) {
            return refused;
        }
        const login = await serverConnection.requestLoginToken(url, code);
        if (!login.ok) {
            return login;
        }
        beginTransfer(login);
        return { ok: true };
    });

    ipcMain.handle('vrcx-mode-use-server', async (_event, url, code) => {
        const refused = refusal('use-server');
        if (refused) {
            return refused;
        }
        const login = await serverConnection.requestLoginToken(url, code);
        if (!login.ok) {
            return login;
        }
        joinServer(login);
        return { ok: true };
    });

    // With the server's identity provider (VRCX_OIDC_*), which has replaced
    // the code there: a device login. `start` hands back the code and link to
    // show; `poll` asks whether it has been approved and, once it has, does
    // what the code handlers above do. The token stays in this process.
    ipcMain.handle('vrcx-mode-oidc-start', async (_event, url, action) => {
        if (action !== 'transfer' && action !== 'use-server') {
            return { ok: false, error: 'Unknown action.' };
        }
        return refusal(action) ?? (await serverConnection.oidcDeviceStart(url));
    });

    ipcMain.handle('vrcx-mode-oidc-poll', async (_event, url, deviceCode, action) => {
        if (action !== 'transfer' && action !== 'use-server') {
            return { ok: false, error: 'Unknown action.' };
        }
        const refused = refusal(action);
        if (refused) {
            return refused;
        }
        const result = await serverConnection.oidcDevicePoll(url, deviceCode);
        if (!result.ok || result.status !== 'ok') {
            return result.ok ? { ok: true, status: result.status } : result;
        }
        const login = { url: result.url, token: result.token };
        if (action === 'transfer') {
            beginTransfer(login);
        } else {
            joinServer(login);
        }
        return { ok: true, status: 'ok' };
    });

    ipcMain.handle('vrcx-transfer-state', () => state);

    // After a failed transfer: back to the app, still local, nothing was changed.
    ipcMain.handle('vrcx-transfer-abort', () => {
        state = { phase: 'idle', sent: 0, total: 0, error: null };
        host.loadRealApp();
    });
}

module.exports = { install };
