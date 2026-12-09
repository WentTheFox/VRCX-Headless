'use strict';
/**
 * Fork: the desktop client's connection to the headless server (phase 5):
 * the server list, TOTP pairing, the agent channel, the relayed pipeline
 * stream, the health check and the `vrcx-rpc` relay, with their IPC
 * handlers. Moved out of `main.js` unchanged (AGENTS.md §2, invariant 7);
 * `main.js` requires it where the code used to be, and passes in the few
 * things it owns through `install()`.
 */
const { ipcMain, shell } = require('electron');
const { WebSocket: WsClient } = require('ws');
const { refreshWithRetry, isTransientStatus } = require('./sessionRetry');

/**
 * What `main.js` owns and this module uses, set by `install()` before any
 * handler below can run (they need a window, which comes later).
 *
 * @type {{
 *     getMainWindow: () => import('electron').BrowserWindow | undefined;
 *     getVRCXStorage: () => any;
 *     loadRealApp: () => void;
 *     loadServerSetup: () => void;
 *     restartApp: () => void;
 *     callDotNetMethodChecked: (className: unknown, methodName: unknown, args: unknown[]) => unknown;
 * }}
 */
let host;

// #region | Phase 5: headless server connection (agent channel + RPC relay)
//
// "Always external" (decided with the user): this process never spawns or
// embeds a server itself, it always connects to a `serve` instance running
// elsewhere. The renderer never talks to that server directly — a fetch
// from the renderer to a remote origin hits real browser CORS, which the
// server has deliberately never had to answer (phase 4's own design note).
// Routing everything through the main process instead sidesteps that
// entirely, using the exact same "renderer asks main, main does the real
// work" shape `callDotNetMethod` above already uses for native calls.

/** @type {string | null} */
let serverUrl = null;
/** @type {string | null} */
let serverToken = null;
/**
 * Every server this client has ever paired with, not just the active one —
 * `{url, token, label, isDefault}[]`, persisted as one JSON blob under
 * `VRCX_Servers`. `serverUrl`/`serverToken` above stay exactly what they
 * always were (the *active* connection's own cache, read by every existing
 * call site); this is the backing store `completeSession()` also upserts
 * into, and what the `vrcx-list-servers`/`vrcx-switch-server`/etc. IPC
 * handlers below operate on.
 *
 * @type {{ url: string; token: string; label: string; isDefault: boolean }[]}
 */
let servers = [];
/** @type {import('ws').WebSocket | null} */
let agentSocket = null;
/** @type {NodeJS.Timeout | null} */
let agentReconnectTimer = null;
/**
 * The relayed pipeline connection (`client-desktop/shims/pipeline-relay.ts`)
 * — unlike `agentSocket`, this isn't kept alive by main.js itself; the
 * renderer's own `websocket.js` retry loop (unmodified) drives reconnects by
 * constructing a fresh relay `WebSocket` object, which calls
 * `vrcx-stream-connect` again. Only one at a time, same as the real pipeline
 * connection it replaces.
 *
 * @type {import('ws').WebSocket | null}
 */
let streamSocket = null;
/**
 * Names this app instance to the server (`X-Vrcx-Client` on RPC calls,
 * `?client=` on the stream socket) so settings sync does not echo this
 * instance's own config writes back to it. See `server/src/config-sync.ts`.
 */
const rpcClientId = require('crypto').randomUUID();
/**
 * Updated opportunistically by every `vrcx-rpc` call and a periodic
 * health-check timer; pushed to the renderer on change (not every tick) so
 * the "Headless" status-bar indicator (`src/components/HeadlessServerStatus.vue`)
 * can reflect it without polling.
 *
 * @type {boolean}
 */
let serverReachable = true;
/** @type {NodeJS.Timeout | null} */
let serverHealthCheckTimer = null;
/**
 * Which stored server's sign-in screen `client-desktop/setup.js` should open
 * first — set when the active server was just logged out, or when "Sign in"
 * was picked for an entry whose token was cleared. The setup page is a fresh
 * page load, so this is the one piece of state that says "start on this
 * server, not the picker". `vrcx-take-sign-in-url` consumes it.
 *
 * @type {string | null}
 */
let pendingSignInUrl = null;

/**
 * Node's `fetch` (undici) collapses every network-level failure — refused
 * connection, DNS failure, timeout, a broken TLS handshake — into the same
 * unhelpful top-level `Error: fetch failed`, with the actual reason nested
 * one level down in `err.cause` (a plain error, or an `AggregateError` with
 * `.errors` when DNS resolves to multiple addresses and all of them fail).
 * Found live (2026-08-23): a user pointing the setup screen at a port
 * nothing was listening on saw only "fetch failed", with no way to tell a
 * refused connection from a typo'd hostname or a firewalled port. Every
 * `fetchJson` caller already surfaces `err.message` straight to the user
 * (the setup screen, the "Headless" status panel's add-server form, etc.),
 * so unwrapping the cause once here — rather than in each of the ~8 call
 * sites — is what actually reaches them instead of a dead end.
 *
 * @param {unknown} err
 * @returns {string}
 */
function describeFetchError(err) {
    if (!(err instanceof Error) || err.message !== 'fetch failed' || !err.cause) {
        return err instanceof Error ? err.message : String(err);
    }
    const cause = err.cause;
    const causes = Array.isArray(cause?.errors) ? cause.errors : [cause];
    const codes = new Set(causes.map((c) => c?.code).filter(Boolean));
    if (codes.has('ECONNREFUSED')) {
        return 'Connection refused — is a VRCX server actually running at that address and port?';
    }
    if (codes.has('ENOTFOUND') || codes.has('EAI_AGAIN')) {
        return 'Could not resolve that hostname — check the URL for typos.';
    }
    if (codes.has('ETIMEDOUT') || codes.has('UND_ERR_CONNECT_TIMEOUT')) {
        return 'Connection timed out — the address may be unreachable (wrong network or VPN?).';
    }
    if (codes.has('ECONNRESET')) {
        return 'Connection was reset by the server.';
    }
    if (
        codes.has('DEPTH_ZERO_SELF_SIGNED_CERT') ||
        codes.has('SELF_SIGNED_CERT_IN_CHAIN') ||
        codes.has('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
    ) {
        return "The server's certificate is self-signed and not yet trusted here — import its CA certificate below.";
    }
    if (codes.has('CERT_HAS_EXPIRED')) {
        return "The server's TLS certificate has expired.";
    }
    const detail = causes
        .map((c) => c?.message)
        .filter(Boolean)
        .join('; ');
    return detail || err.message;
}

/**
 * @param {string} url
 * @param {import('node:https').RequestOptions & { body?: string }} options
 * @returns {Promise<{ status: number; body: any }>}
 */
async function fetchJson(url, options) {
    let response;
    try {
        response = await fetch(url, options);
    } catch (err) {
        throw new Error(describeFetchError(err), { cause: err });
    }
    let body = null;
    try {
        body = await response.json();
    } catch {
        // A non-JSON or empty response (e.g. a proxy's own error page)
        // leaves body as null; callers treat that as "no usable body"
        // rather than throwing.
    }
    return { status: response.status, body };
}

/**
 * Opens the agent WebSocket to the currently configured server, answering
 * every forwarded `(className, methodName, args)` call with the *same*
 * `interopApi.callMethod` the renderer's own direct native calls already
 * use (`callDotNetMethod` above) — the agent channel is the server reaching
 * into this same capability, not a separate implementation of it.
 * Reconnects after 5s on close, mirroring `src/services/websocket.js`'s own
 * pipeline-reconnect interval, for as long as a server URL/token is set.
 */
/**
 * Pushes `vrcx-server-status-changed` to the renderer only when
 * `serverReachable` actually flips, not on every check — the "Headless"
 * status-bar indicator (`src/components/HeadlessServerStatus.vue`) listens
 * for this instead of polling.
 *
 * @param {boolean} reachable
 */
function setServerReachable(reachable) {
    if (reachable === serverReachable) {
        return;
    }
    serverReachable = reachable;
    const mainWindow = host.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vrcx-server-status-changed', {
            url: serverUrl,
            reachable: serverReachable
        });
    }
}

const HEALTH_CHECK_INTERVAL_MS = 20_000;

/**
 * A cheap authenticated ping on a flat interval, regardless of other RPC
 * traffic — simpler than tracking idle time between real requests, and
 * negligible cost. `vrcx-rpc` below also updates `serverReachable`
 * opportunistically on every real call, so this timer mostly matters
 * during idle periods (an open app with nothing happening) where nothing
 * else would otherwise notice a dropped connection for a while.
 */
function startServerHealthCheck() {
    stopServerHealthCheck();
    serverHealthCheckTimer = setInterval(async () => {
        if (!serverUrl || !serverToken) {
            return;
        }
        try {
            await fetchJson(`${serverUrl}/api/rpc`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${serverToken}`
                },
                body: JSON.stringify({
                    target: 'config',
                    method: 'getString',
                    args: ['lastUserLoggedIn', '']
                })
            });
            // Any real HTTP response (even a 401) means the server was
            // reachable — only a network-level failure below means it wasn't.
            setServerReachable(true);
        } catch {
            setServerReachable(false);
        }
    }, HEALTH_CHECK_INTERVAL_MS);
}

function stopServerHealthCheck() {
    if (serverHealthCheckTimer) {
        clearInterval(serverHealthCheckTimer);
        serverHealthCheckTimer = null;
    }
}

function connectAgentSocket() {
    if (agentReconnectTimer) {
        clearTimeout(agentReconnectTimer);
        agentReconnectTimer = null;
    }
    if (agentSocket) {
        agentSocket.removeAllListeners();
        try {
            agentSocket.close();
        } catch {
            // already closed/closing
        }
        agentSocket = null;
    }
    if (!serverUrl || !serverToken) {
        return;
    }
    const wsUrl = `${serverUrl.replace(/^http/, 'ws')}/api/agent`;
    const ws = new WsClient(wsUrl, {
        headers: { Authorization: `Bearer ${serverToken}` }
    });
    ws.on('open', () => console.log('Connected to server agent channel'));
    ws.on('message', async (data) => {
        /** @type {{ requestId?: unknown; className?: unknown; methodName?: unknown; args?: unknown }} */
        let message;
        try {
            message = JSON.parse(data.toString());
        } catch {
            return;
        }
        const { requestId, className, methodName, args } = message;
        if (typeof requestId !== 'string') {
            return;
        }
        try {
            const result = await host.callDotNetMethodChecked(className, methodName, Array.isArray(args) ? args : []);
            ws.send(JSON.stringify({ requestId, ok: true, result }));
        } catch (err) {
            ws.send(
                JSON.stringify({
                    requestId,
                    ok: false,
                    error: err?.message ?? String(err)
                })
            );
        }
    });
    ws.on('close', () => {
        if (agentSocket === ws) {
            agentSocket = null;
        }
        if (serverUrl && serverToken) {
            agentReconnectTimer = setTimeout(connectAgentSocket, 5000);
        }
    });
    ws.on('error', (err) => {
        console.error('Agent channel error:', err.message);
    });
    agentSocket = ws;
}

/**
 * Closes the relayed pipeline socket, if one is open, without touching the
 * renderer's own reconnect loop: it notices the close and asks main to
 * connect again if it still needs the stream.
 */
function closeStreamSocket() {
    if (streamSocket) {
        streamSocket.removeAllListeners();
        try {
            streamSocket.close();
        } catch {
            // already closed/closing
        }
        streamSocket = null;
    }
}

/**
 * `client-desktop/shims/pipeline-relay.ts`'s counterpart: opens the real
 * `/api/stream` connection here (where the server token actually lives) and
 * forwards every frame to the renderer's relayed `WebSocket` object
 * verbatim, so `src/services/websocket.js`'s unmodified `handlePipeline`
 * still does all the real work. Found live (2026-08-17): without this, the
 * desktop renderer connected straight to VRChat's real pipeline instead —
 * a second connection racing the server's own already-open one for the same
 * account's `/auth` token, intermittently invalidating each other and
 * producing a real "authToken doesn't correspond with an active session"
 * pipeline error.
 */
ipcMain.on('vrcx-stream-connect', () => {
    closeStreamSocket();
    if (!serverUrl || !serverToken) {
        return;
    }
    const wsUrl = `${serverUrl.replace(/^http/, 'ws')}/api/stream?client=${rpcClientId}`;
    const ws = new WsClient(wsUrl, {
        headers: { Authorization: `Bearer ${serverToken}` }
    });
    const send = (payload) => {
        const mainWindow = host.getMainWindow();
        if (streamSocket === ws && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vrcx-stream-event', payload);
        }
    };
    ws.on('open', () => send({ type: 'open' }));
    ws.on('message', (data) => send({ type: 'message', data: data.toString() }));
    ws.on('close', (code, reason) => {
        send({ type: 'close', code, reason: reason?.toString() });
        if (streamSocket === ws) {
            streamSocket = null;
        }
    });
    ws.on('error', (err) => {
        console.error('Stream channel error:', err.message);
    });
    streamSocket = ws;
});

ipcMain.on('vrcx-stream-close', () => {
    closeStreamSocket();
});

/**
 * Rotates the stored token into a fresh one with a full new expiry
 * (`server/src/http-server.ts`'s `/api/session/refresh`,
 * `server/src/http-auth.ts`'s `SESSION_TTL_MS`) instead of just probing
 * validity — every launch that still has a good token slides the "stay
 * logged in" window forward rather than counting down from the original
 * pairing. Same shape as `client-web/bootstrap.ts`'s `refreshSession()`.
 * 401 (or any other failure) means the stored token is missing, expired,
 * or the server rejected it outright — falls through to the setup screen.
 *
 * @returns {Promise<boolean>}
 */
async function refreshServerSession() {
    if (!serverUrl || !serverToken) {
        return false;
    }
    // Retried while the server is unreachable (autostart can beat the
    // network); a server that answers and refuses the token ends it at once.
    return refreshWithRetry(async () => {
        try {
            const { status: httpStatus, body } = await fetchJson(`${serverUrl}/api/session/refresh`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${serverToken}`
                },
                body: '{}'
            });
            if (isTransientStatus(httpStatus)) {
                return 'unreachable';
            }
            if (httpStatus !== 200 || !body?.ok || !body.token) {
                return 'rejected';
            }
            completeSession(serverUrl, body.token);
            return 'ok';
        } catch {
            return 'unreachable';
        }
    });
}

/**
 * @param {string} url
 * @returns {string}
 */
function serverLabel(url) {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

/**
 * Reads `VRCX_Servers` into `servers`. Migrates the old flat
 * `VRCX_ServerUrl`/`VRCX_ServerToken` keys into a single-entry array (marked
 * default) if `VRCX_Servers` doesn't exist yet — the legacy keys are left
 * alone afterward rather than deleted, since removing them buys nothing and
 * a read-only migration should stay exactly that.
 */
function loadServers() {
    const raw = host.getVRCXStorage().Get('VRCX_Servers');
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                servers = parsed;
                return;
            }
        } catch {
            // Corrupt value — fall through to the legacy-key migration
            // below rather than crashing the whole app over a bad string.
        }
    }
    const legacyUrl = host.getVRCXStorage().Get('VRCX_ServerUrl');
    const legacyToken = host.getVRCXStorage().Get('VRCX_ServerToken');
    if (legacyUrl && legacyToken) {
        servers = [
            {
                url: legacyUrl,
                token: legacyToken,
                label: serverLabel(legacyUrl),
                isDefault: true
            }
        ];
        saveServers();
        return;
    }
    servers = [];
}

function saveServers() {
    host.getVRCXStorage().Set('VRCX_Servers', JSON.stringify(servers));
    host.getVRCXStorage().Save();
}

/**
 * @returns {{ url: string; token: string; label: string; isDefault: boolean } | null}
 */
function getDefaultServer() {
    return servers.find((s) => s.isDefault) ?? servers[0] ?? null;
}

/**
 * Adds or updates a server entry and persists the whole list.
 * `completeSession()` calls this on every login/refresh, so `isDefault`
 * left `undefined` (not `false`) is what "don't touch the existing default
 * flag" means here — an ordinary token refresh must not silently un-default
 * whatever was already the default just because it happened to refresh
 * first. The very first server ever added still becomes default
 * automatically (`servers.length === 0` at insert time).
 *
 * @param {string} url
 * @param {string} token
 * @param {{ isDefault?: boolean }} [options]
 */
function upsertServer(url, token, { isDefault } = {}) {
    const existing = servers.find((s) => s.url === url);
    if (existing) {
        existing.token = token;
        if (isDefault !== undefined) {
            existing.isDefault = isDefault;
        }
    } else {
        servers.push({
            url,
            token,
            label: serverLabel(url),
            isDefault: isDefault ?? servers.length === 0
        });
    }
    if (isDefault) {
        for (const s of servers) {
            if (s.url !== url) {
                s.isDefault = false;
            }
        }
    }
    saveServers();
}

/**
 * Refuses to remove the currently-active server — the renderer's own UI is
 * expected to check `active` (from `vrcx-list-servers`) and disable that
 * row, this is the backstop. Best-effort `/api/logout` for the removed
 * entry's own token; failures are swallowed since the entry is being
 * deleted either way and there's no meaningful recovery action if the
 * server itself can't be reached to log out of.
 *
 * @param {string} url
 * @returns {Promise<{ ok: true } | { ok: false; error: string }>}
 */
async function removeServer(url) {
    if (url === serverUrl) {
        return { ok: false, error: 'Switch away from this server first.' };
    }
    const target = servers.find((s) => s.url === url);
    if (!target) {
        return { ok: false, error: 'Unknown server.' };
    }
    try {
        await fetchJson(`${url}/api/logout`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${target.token}`
            },
            body: '{}'
        });
    } catch {
        // Best-effort — see doc comment above.
    }
    const wasDefault = target.isDefault;
    servers = servers.filter((s) => s.url !== url);
    if (wasDefault && servers.length > 0) {
        servers[0].isDefault = true;
    }
    saveServers();
    return { ok: true };
}

/**
 * Signs this device out of a stored server without forgetting it: the entry
 * (URL, label, default flag) stays in `VRCX_Servers`, only its token is
 * dropped, so the setup picker still lists it and can sign in again with a
 * fresh TOTP/OIDC login.
 *
 * A best-effort `/api/logout` also destroys the server-side session that
 * token belonged to, rather than leaving it valid until its TTL; the logout
 * itself never depends on that request succeeding, since the user asked to
 * stop using this device with that server.
 *
 * Logging out of the *active* server disconnects this process and loads the
 * setup screen, which opens straight on that entry's sign-in form. Other
 * servers only lose their stored token.
 *
 * @param {string} url
 * @returns {Promise<{ ok: true } | { ok: false; error: string }>}
 */
async function logoutServer(url) {
    const target = servers.find((s) => s.url === url);
    if (!target) {
        return { ok: false, error: 'Unknown server.' };
    }
    try {
        await fetchJson(`${url}/api/logout`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${target.token}`
            },
            body: '{}'
        });
    } catch {
        // Best-effort — see the doc comment above.
    }
    target.token = '';
    saveServers();
    if (url === serverUrl) {
        disconnectActiveServer();
        pendingSignInUrl = url;
        host.loadServerSetup();
    }
    return { ok: true };
}

/**
 * Opens the setup page straight on a stored server's sign-in form, for an
 * entry whose token was cleared by logout. The current connection is left
 * alone: signing in calls `completeSession()`, which re-points everything,
 * and abandoning the setup page just leaves the running server as it was.
 *
 * @param {string} url
 * @returns {{ ok: true } | { ok: false; error: string }}
 */
function startSignIn(url) {
    if (!servers.some((s) => s.url === url)) {
        return { ok: false, error: 'Unknown server.' };
    }
    if (url === serverUrl) {
        return { ok: false, error: 'Already signed in to that server.' };
    }
    pendingSignInUrl = url;
    host.loadServerSetup();
    return { ok: true };
}

/**
 * @param {string} url
 * @returns {boolean} Whether a matching server was found
 */
function setDefaultServer(url) {
    let found = false;
    for (const s of servers) {
        s.isDefault = s.url === url;
        found ||= s.isDefault;
    }
    if (found) {
        saveServers();
    }
    return found;
}

/**
 * Shared by `connectToServer` and `confirmTotpSetup` — both end with "we
 * have a fresh session token for this server, remember it and open the
 * agent channel." Also the write path for `servers` (§ above) — every
 * successful login/refresh keeps that list's copy of this server's token
 * in sync, not just the active `serverUrl`/`serverToken` cache.
 *
 * @param {string} normalizedUrl
 * @param {string} token
 */
function completeSession(normalizedUrl, token) {
    serverUrl = normalizedUrl;
    serverToken = token;
    upsertServer(normalizedUrl, token);
    connectAgentSocket();
    startServerHealthCheck();
}

/**
 * Drops the active connection without touching `servers`: this device no
 * longer holds a session for it, so the agent and stream sockets close and
 * the health check stops. The entry itself (URL, label, default flag) is
 * left for `logoutServer` to persist.
 */
function disconnectActiveServer() {
    serverUrl = null;
    serverToken = null;
    serverReachable = true;
    stopServerHealthCheck();
    connectAgentSocket();
    closeStreamSocket();
}

/**
 * Trades a TOTP code for a session token, without making that server the
 * active one (`completeSession` does that). The mode switch uses this: it
 * must reach the server before the desktop stops being a local client.
 *
 * @param {string} url
 * @param {string} code The 6-digit TOTP code from the user's authenticator app
 * @returns {Promise<{ ok: true; url: string; token: string } | { ok: false; error: string }>}
 */
async function requestLoginToken(url, code) {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    let response;
    try {
        response = await fetchJson(`${normalizedUrl}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code })
        });
    } catch (err) {
        return {
            ok: false,
            error: `Could not reach the server: ${err.message}`
        };
    }
    if (response.status !== 200 || !response.body?.ok || !response.body.token) {
        return {
            ok: false,
            error: response.body?.error ?? `Login failed (${response.status})`
        };
    }
    return { ok: true, url: normalizedUrl, token: response.body.token };
}

/**
 * @param {string} url
 * @param {string} code The 6-digit TOTP code from the user's authenticator app
 * @returns {Promise<{ ok: true } | { ok: false; error: string }>}
 */
async function connectToServer(url, code) {
    const login = await requestLoginToken(url, code);
    if (!login.ok) {
        return login;
    }
    completeSession(login.url, login.token);
    return { ok: true };
}

/**
 * `/api/totp/setup`'s status code doubles as "is this server already
 * enrolled?" — same convention `client-web/bootstrap.ts` relies on. 200
 * means no (hands back a fresh secret + QR URI), 403 means yes.
 *
 * @param {string} url
 * @returns {Promise<{ needed: true; secret: string; uri: string } | { needed: false }>}
 */
async function checkTotpSetupNeeded(url) {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    const response = await fetchJson(`${normalizedUrl}/api/totp/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
    });
    if (response.status === 403) {
        return { needed: false };
    }
    if (response.status !== 200 || !response.body?.ok) {
        throw new Error(response.body?.error ?? `Could not reach the server (${response.status})`);
    }
    return {
        needed: true,
        secret: response.body.secret,
        uri: response.body.uri
    };
}

/**
 * @param {string} url
 * @param {string} secret
 * @param {string} code
 * @returns {Promise<{ ok: true } | { ok: false; error: string }>}
 */
async function confirmTotpSetup(url, secret, code) {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    let response;
    try {
        response = await fetchJson(`${normalizedUrl}/api/totp/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret, code })
        });
    } catch (err) {
        return {
            ok: false,
            error: `Could not reach the server: ${err.message}`
        };
    }
    if (response.status !== 200 || !response.body?.ok || !response.body.token) {
        return {
            ok: false,
            error: response.body?.error ?? `Confirm failed (${response.status})`
        };
    }
    completeSession(normalizedUrl, response.body.token);
    return { ok: true };
}

ipcMain.handle('vrcx-connect-server', async (_event, url, code) => {
    const result = await connectToServer(url, code);
    if (result.ok) {
        host.loadRealApp();
    }
    return result;
});

ipcMain.handle('vrcx-totp-setup', async (_event, url) => {
    try {
        return { ok: true, ...(await checkTotpSetupNeeded(url)) };
    } catch (err) {
        return { ok: false, error: err.message ?? String(err) };
    }
});

ipcMain.handle('vrcx-totp-confirm', async (_event, url, secret, code) => {
    const result = await confirmTotpSetup(url, secret, code);
    if (result.ok) {
        host.loadRealApp();
    }
    return result;
});

// #region | "Sign in with <provider>" (the server's VRCX_OIDC_*), which
// replaces the code login on a server that has it: the device grant. The
// server talks to the provider; this process only relays its answers, so it
// needs no provider address, client ID or CA trust, and a session token
// still only ever comes from the server's own response.

ipcMain.handle('vrcx-oidc-config', async (_event, url) => {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    try {
        const response = await fetchJson(`${normalizedUrl}/api/oidc/config`);
        return response.body?.enabled ? { enabled: true, name: response.body.name } : { enabled: false };
    } catch {
        // An older server without the route, or unreachable: the code form stays.
        return { enabled: false };
    }
});

/**
 * Step one of a device login: ask the server for a code and a link, and open
 * the link in the user's browser (only ever an http(s) one).
 *
 * @param {string} url
 * @returns {Promise<
 *     | { ok: true; deviceCode: string; userCode: string; link: string; interval: number; expiresIn: number }
 *     | { ok: false; error: string }
 * >}
 */
async function oidcDeviceStart(url) {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    let response;
    try {
        response = await fetchJson(`${normalizedUrl}/api/oidc/device/start`, { method: 'POST' });
    } catch (err) {
        return { ok: false, error: `Could not reach the server: ${err.message}` };
    }
    if (response.status !== 200 || !response.body?.ok) {
        return { ok: false, error: response.body?.error ?? `Sign-in failed (${response.status})` };
    }
    const { deviceCode, userCode, verificationUri, verificationUriComplete, interval, expiresIn } = response.body;
    const link = verificationUriComplete ?? verificationUri;
    if (/^https?:\/\//i.test(link ?? '')) {
        shell.openExternal(link).catch(() => {});
    }
    return { ok: true, deviceCode, userCode, link, interval, expiresIn };
}

/**
 * Step two: has the user approved it yet? The token comes back to the caller
 * in the main process only; no IPC handler passes it on to a page.
 *
 * @param {string} url
 * @param {string} deviceCode
 * @returns {Promise<
 *     | { ok: true; status: 'ok'; url: string; token: string }
 *     | { ok: true; status: string }
 *     | { ok: false; error: string }
 * >}
 */
async function oidcDevicePoll(url, deviceCode) {
    const normalizedUrl = String(url).replace(/\/+$/, '');
    let response;
    try {
        response = await fetchJson(`${normalizedUrl}/api/oidc/device/poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceCode })
        });
    } catch (err) {
        return { ok: false, error: `Could not reach the server: ${err.message}` };
    }
    if (response.status !== 200 || !response.body?.ok) {
        return { ok: false, error: response.body?.error ?? `Sign-in failed (${response.status})` };
    }
    if (response.body.status === 'ok' && response.body.token) {
        return { ok: true, status: 'ok', url: normalizedUrl, token: response.body.token };
    }
    return { ok: true, status: response.body.status };
}

ipcMain.handle('vrcx-oidc-device-start', (_event, url) => oidcDeviceStart(url));

// The sign-in screen: an approved login becomes this app's session.
ipcMain.handle('vrcx-oidc-device-poll', async (_event, url, deviceCode) => {
    const result = await oidcDevicePoll(url, deviceCode);
    if (result.ok && result.status === 'ok') {
        completeSession(result.url, result.token);
        host.loadRealApp();
        return { ok: true, status: 'ok' };
    }
    return result;
});

// #endregion

// #region | Multi-server: list/switch/remove/default, for
// src/components/HeadlessServerStatus.vue's post-auth server-switcher
// panel. Adding a *new* server reuses vrcx-connect-server/vrcx-totp-confirm
// above as-is — completeSession() already upserts into `servers`, and
// loadRealApp()'s fresh page load is exactly the "start clean" a
// newly-added server needs too, no separate handler required for that half.

ipcMain.handle('vrcx-list-servers', () =>
    servers.map(({ url, token, label, isDefault }) => ({
        url,
        label,
        isDefault,
        active: url === serverUrl,
        signedIn: url === serverUrl || Boolean(token)
    }))
);

/**
 * Re-activates an already-paired server without asking for a fresh TOTP
 * code — the stored token from a previous pairing is used directly,
 * validated via the same `/api/session/refresh` call `refreshServerSession`
 * makes for the active connection, just scoped to a specific stored entry.
 * Switching also makes the target the new default: the natural reading of
 * "switch servers" is "this is what I want running", including on the next
 * launch — `vrcx-set-default-server` below is for the rarer case of
 * designating a future default without switching to it right now.
 */
ipcMain.handle('vrcx-switch-server', async (_event, url) => {
    const target = servers.find((s) => s.url === url);
    if (!target) {
        return { ok: false, error: 'Unknown server.' };
    }
    if (!target.token) {
        return { ok: false, error: 'That server is signed out — sign in to it again.' };
    }
    let response;
    try {
        response = await fetchJson(`${target.url}/api/session/refresh`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${target.token}`
            },
            body: '{}'
        });
    } catch (err) {
        return {
            ok: false,
            error: `Could not reach ${target.url}: ${err.message}`
        };
    }
    if (response.status !== 200 || !response.body?.ok || !response.body.token) {
        return {
            ok: false,
            error: 'The stored session for that server is no longer valid — remove it and pair again.'
        };
    }
    target.token = response.body.token;
    setDefaultServer(url);
    host.restartApp();
    return { ok: true };
});

ipcMain.handle('vrcx-remove-server', (_event, url) => removeServer(url));
ipcMain.handle('vrcx-logout-server', (_event, url) => logoutServer(url));
ipcMain.handle('vrcx-sign-in-server', (_event, url) => startSignIn(url));

ipcMain.handle('vrcx-take-sign-in-url', () => {
    const url = pendingSignInUrl;
    pendingSignInUrl = null;
    return url;
});

ipcMain.handle('vrcx-set-default-server', (_event, url) => {
    const ok = setDefaultServer(url);
    return ok ? { ok: true } : { ok: false, error: 'Unknown server.' };
});

ipcMain.handle('vrcx-get-server-status', () => {
    const active = servers.find((s) => s.url === serverUrl);
    return {
        url: serverUrl,
        label: active?.label ?? (serverUrl ? serverLabel(serverUrl) : null),
        reachable: serverReachable
    };
});

// #endregion

ipcMain.handle('vrcx-rpc', async (_event, target, method, args) => {
    if (!serverUrl || !serverToken) {
        return { ok: false, error: 'Not connected to a server' };
    }
    try {
        const { status: httpStatus, body } = await fetchJson(`${serverUrl}/api/rpc`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${serverToken}`,
                'X-Vrcx-Client': rpcClientId
            },
            body: JSON.stringify({ target, method, args })
        });
        // A real HTTP response — even a 401 — means the server itself was
        // reachable; only the network-level catch below means it wasn't.
        setServerReachable(true);
        if (httpStatus === 401) {
            return {
                ok: false,
                error: 'Not authenticated with the VRCX server'
            };
        }
        return body ?? { ok: false, error: `Unexpected response (${httpStatus})` };
    } catch (err) {
        setServerReachable(false);
        return { ok: false, error: err?.message ?? String(err) };
    }
});

// #endregion

/**
 * Relays `GET /api/update-check` (`server/src/update-check.ts`) the same
 * way every other server-facing call here does — the renderer can't reach
 * the server directly (CORS), so main.js does the authenticated fetch and
 * hands back the JSON.
 */
ipcMain.handle('vrcx-check-update', async () => {
    if (!serverUrl || !serverToken) {
        return { ok: false };
    }
    try {
        const { status: httpStatus, body } = await fetchJson(`${serverUrl}/api/update-check`, {
            headers: { Authorization: `Bearer ${serverToken}` }
        });
        if (httpStatus !== 200 || !body?.ok) {
            return { ok: false };
        }
        return { ok: true, result: body.result };
    } catch {
        return { ok: false };
    }
});

/**
 * Loads the stored servers, makes the default one active and refreshes its
 * session. Resolves true when the real app can load.
 *
 * Reads the *default* entry from the multi-server list, not a flat
 * single-server key — loadServers() also handles migrating an older
 * install's VRCX_ServerUrl/VRCX_ServerToken into that list the first time it
 * runs.
 *
 * @returns {Promise<boolean>}
 */
function connectDefaultServer() {
    loadServers();
    const defaultServer = getDefaultServer();
    serverUrl = defaultServer?.url ?? null;
    serverToken = defaultServer?.token ?? null;
    return refreshServerSession();
}

/**
 * @param {typeof host} hostDeps
 */
function install(hostDeps) {
    host = hostDeps;
    return {
        getServerUrl: () => serverUrl,
        getServerToken: () => serverToken,
        fetchJson,
        requestLoginToken,
        oidcDeviceStart,
        oidcDevicePoll,
        upsertServer,
        loadServers,
        getDefaultServer,
        connectDefaultServer
    };
}

module.exports = { install };
