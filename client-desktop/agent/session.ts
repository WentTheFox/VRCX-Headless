/**
 * Picks the stored default server for the headless desktop agent and
 * refreshes its bearer session, using the same `VRCX_Servers` list and
 * `/api/session/refresh` flow as the Electron main process
 * (`overlay/src-electron/serverConnection.js`).
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    readServers,
    writeServers,
    getDefaultServer,
    upsertServer
} = require('../../overlay/src-electron/serverList.js');
const { fetchJson, describeFetchError } = require('../../overlay/src-electron/serverHttp.js');
const { refreshWithRetry, isTransientStatus } = require('../../overlay/src-electron/sessionRetry.js');

export type StoredServer = {
    url: string;
    token: string;
    label?: string;
    isDefault?: boolean;
};

export type SessionStorage = {
    Get(key: string): string;
    Set(key: string, value: string): void;
    Save(): void;
};

export type ActiveServer = { url: string; token: string };

export type ConnectResult = { ok: boolean; server?: ActiveServer; error?: string };

/**
 * Refreshes the stored token of the default server, persisting the new token
 * in the server list. Unreachable servers are retried with the same back-off
 * as Electron's startup; a server that refuses the token ends at once.
 */
export async function connectDefaultServer(
    storage: SessionStorage,
    options: { retryDelays?: number[]; sleep?: (ms: number) => Promise<void> } = {}
): Promise<ConnectResult> {
    const servers = readServers(storage);
    const server = getDefaultServer(servers);
    if (!server) {
        return { ok: false, error: 'No server is paired on this machine.' };
    }
    if (!server.url || !server.token) {
        return { ok: false, error: 'The default server has no stored session.' };
    }
    let lastError = '';
    const refreshed = await refreshWithRetry(
        async () => {
            try {
                const { status: httpStatus, body } = await fetchJson(`${server.url}/api/session/refresh`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${server.token}`
                    },
                    body: '{}'
                });
                if (isTransientStatus(httpStatus)) {
                    lastError = `The server is not ready (${httpStatus}).`;
                    return 'unreachable';
                }
                if (httpStatus !== 200 || !body?.ok || typeof body.token !== 'string' || !body.token) {
                    lastError = body?.error ?? `The stored session for ${server.url} was refused (${httpStatus}).`;
                    return 'rejected';
                }
                upsertServer(servers, server.url, body.token);
                writeServers(storage, servers);
                server.token = body.token;
                return 'ok';
            } catch (err) {
                lastError = describeFetchError(err);
                return 'unreachable';
            }
        },
        { delays: options.retryDelays, sleep: options.sleep }
    );
    if (!refreshed) {
        return {
            ok: false,
            error: lastError || `Could not reach ${server.url}.`
        };
    }
    return { ok: true, server: { url: server.url, token: server.token } };
}
