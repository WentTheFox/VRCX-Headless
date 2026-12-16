/**
 * The agent's connection to headless servers, without Electron: the stored
 * server list, TOTP/OIDC pairing, the active bearer session, `/api/rpc`,
 * `/api/sync`, health/update checks and the device-channel transport.
 *
 * This is the Electron-free core the Electron main process's
 * `serverConnection.js` wraps with IPC handlers; the loopback bridge backend
 * calls it directly.
 */
import { createRequire } from 'node:module';

import type { ActiveServer } from './session.ts';

const require = createRequire(import.meta.url);
const {
    readServers,
    writeServers,
    getDefaultServer,
    upsertServer,
    setDefaultServer
} = require('../../overlay/src-electron/serverList.js');
const { fetchJson, describeFetchError, classifyRpcFailure } = require('../../overlay/src-electron/serverHttp.js');
const { refreshWithRetry, isTransientStatus } = require('../../overlay/src-electron/sessionRetry.js');
const { serverLabel } = require('../../overlay/src-electron/serverList.js');
const { WebSocket: WsClient } = require('ws');

export type SessionStorage = {
    Get(key: string): string;
    Set(key: string, value: string): void;
    Save(): void;
};

type StoredServer = { url: string; token: string; label?: string; isDefault?: boolean };

export type ServerEvent =
    | { name: 'sync'; data: Record<string, unknown> }
    | { name: 'serverStatusChanged'; data: Record<string, unknown> }
    | { name: 'serverRestartRequested'; data: Record<string, unknown> }
    | { name: 'sessionConnected'; data: { url: string } };

export type SessionOptions = {
    storage: SessionStorage;
    appVersion: string;
    openUrl?: (url: string) => void;
    log?: (message: string, detail?: unknown) => void;
};

export type ConnectResult = { ok: boolean; server?: ActiveServer; error?: string };

const RPC_TIMEOUT_MIN_MS = 1_000;
const RPC_TIMEOUT_MAX_MS = 120_000;
const RPC_TIMEOUT_DEFAULT_MS = 60_000;
const RPC_FORWARDED_HEADERS = ['X-Vrcx-Client', 'X-Vrcx-Request'];
const SYNC_PAUSE_AT = 8 * 1024 * 1024;
const SYNC_RESUME_BELOW = 4 * 1024 * 1024;
const SERVER_VERSION_TTL_MS = 5 * 60 * 1000;
const SERVER_VERSION_FAILURE_TTL_MS = 30 * 1000;
const DEVICE_TIMEOUT_MS = 60_000;

function majorMinor(version: unknown): [number, number] | null {
    const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(String(version ?? ''));
    return match ? [Number(match[1]), Number(match[2])] : null;
}

function rpcTimeoutMs(value: unknown): number | null {
    if (value === null) {
        return null;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return RPC_TIMEOUT_DEFAULT_MS;
    }
    return Math.min(RPC_TIMEOUT_MAX_MS, Math.max(RPC_TIMEOUT_MIN_MS, value));
}

function forwardedRpcHeaders(headers: unknown): Record<string, string> | null {
    if (headers !== undefined && headers !== null && typeof headers !== 'object') {
        return null;
    }
    const forwarded: Record<string, string> = {};
    for (const name of RPC_FORWARDED_HEADERS) {
        const value = (headers as Record<string, unknown> | undefined)?.[name];
        if (value === undefined) {
            continue;
        }
        if (typeof value !== 'string' || /[\r\n]/.test(value)) {
            return null;
        }
        forwarded[name] = value;
    }
    return forwarded;
}

export class AgentServerSession {
    readonly storage: SessionStorage;
    readonly appVersion: string;
    readonly openUrl: (url: string) => void;
    readonly log: (message: string, detail?: unknown) => void;
    /** The active connection; mutated in place so the device agent's getServer closure follows it. */
    readonly active: ActiveServer = { url: '', token: '' };
    servers: StoredServer[] = [];
    reachable = true;
    pendingSignInUrl: string | null = null;
    private listeners = new Set<(event: ServerEvent) => void>();
    private syncSocket: any = null;
    private syncUnacked = 0;
    private syncGeneration = 0;
    private knownServerVersion: { url: string; version: string | null; at: number } | null = null;
    private updateInfoInFlight: { url: string; promise: Promise<{ status: number; body: any }> } | null = null;
    private healthTimer: NodeJS.Timeout | null = null;

    constructor(options: SessionOptions) {
        this.storage = options.storage;
        this.appVersion = options.appVersion;
        this.openUrl = options.openUrl ?? (() => {});
        this.log = options.log ?? (() => {});
    }

    get connected(): boolean {
        return Boolean(this.active.url && this.active.token);
    }

    onEvent(callback: (event: ServerEvent) => void): () => void {
        this.listeners.add(callback);
        return () => this.listeners.delete(callback);
    }

    private emit(event: ServerEvent) {
        for (const listener of this.listeners) {
            try {
                listener(event);
            } catch (err) {
                this.log('Server session event listener failed', err);
            }
        }
    }

    private setReachable(next: boolean) {
        if (next === this.reachable) {
            return;
        }
        this.reachable = next;
        this.emit({ name: 'serverStatusChanged', data: this.getServerStatus() });
    }

    /** Starts the periodic cheap authenticated health check, as Electron does. */
    startHealthCheck(intervalMs = 20_000) {
        this.stopHealthCheck();
        this.healthTimer = setInterval(() => {
            if (!this.connected) {
                return;
            }
            void this.getServerHealth().then((health) => {
                if (health !== null) {
                    this.setReachable(true);
                }
            });
        }, intervalMs);
        this.healthTimer.unref?.();
    }

    stopHealthCheck() {
        if (this.healthTimer) {
            clearInterval(this.healthTimer);
            this.healthTimer = null;
        }
    }

    stop() {
        this.stopHealthCheck();
        this.syncClose();
    }

    /** Reads the stored list and refreshes the default server's session. */
    async connectDefaultServer(
        options: { retryDelays?: number[]; sleep?: (ms: number) => Promise<void> } = {}
    ): Promise<ConnectResult> {
        this.servers = readServers(this.storage) as StoredServer[];
        const server = getDefaultServer(this.servers) as StoredServer | null;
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
                    upsertServer(this.servers, server.url, body.token);
                    writeServers(this.storage, this.servers);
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
            return { ok: false, error: lastError || `Could not reach ${server.url}.` };
        }
        this.active.url = server.url;
        this.active.token = server.token;
        this.startHealthCheck();
        return { ok: true, server: this.active };
    }

    private completeSession(url: string, token: string) {
        const normalized = url.replace(/\/+$/, '');
        this.active.url = normalized;
        this.active.token = token;
        this.servers = readServers(this.storage) as StoredServer[];
        upsertServer(this.servers, normalized, token);
        writeServers(this.storage, this.servers);
        this.startHealthCheck();
        this.emit({ name: 'sessionConnected', data: { url: normalized } });
    }

    private saveServers() {
        writeServers(this.storage, this.servers);
    }

    async refreshServerSession(url: string, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
        try {
            const { status, body } = await fetchJson(`${url}/api/session/refresh`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: '{}'
            });
            if (status !== 200 || !body?.ok || typeof body.token !== 'string' || !body.token) {
                return { ok: false, error: 'The stored session for that server is no longer valid.' };
            }
            upsertServer(this.servers, url, body.token);
            this.saveServers();
            return { ok: true };
        } catch (err) {
            return { ok: false, error: describeFetchError(err) };
        }
    }

    async requestLoginToken(
        url: string,
        code: string
    ): Promise<{ ok: true; url: string; token: string } | { ok: false; error: string }> {
        const normalizedUrl = String(url).replace(/\/+$/, '');
        let response;
        try {
            response = await fetchJson(`${normalizedUrl}/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code })
            });
        } catch (err) {
            return { ok: false, error: `Could not reach the server: ${describeFetchError(err)}` };
        }
        if (response.status !== 200 || !response.body?.ok || !response.body.token) {
            return { ok: false, error: response.body?.error ?? `Login failed (${response.status})` };
        }
        return { ok: true, url: normalizedUrl, token: response.body.token };
    }

    async connectToServer(url: string, code: string): Promise<{ ok: true } | { ok: false; error: string }> {
        const login = await this.requestLoginToken(url, code);
        if (!login.ok) {
            return login;
        }
        this.completeSession(login.url, login.token);
        return { ok: true };
    }

    async checkTotpSetupNeeded(url: string): Promise<{ needed: boolean; secret?: string; uri?: string }> {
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
        return { needed: true, secret: response.body.secret, uri: response.body.uri };
    }

    async confirmTotpSetup(
        url: string,
        secret: string,
        code: string
    ): Promise<{ ok: true } | { ok: false; error: string }> {
        const normalizedUrl = String(url).replace(/\/+$/, '');
        let response;
        try {
            response = await fetchJson(`${normalizedUrl}/api/totp/confirm`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ secret, code })
            });
        } catch (err) {
            return { ok: false, error: `Could not reach the server: ${describeFetchError(err)}` };
        }
        if (response.status !== 200 || !response.body?.ok || !response.body.token) {
            return { ok: false, error: response.body?.error ?? `Confirm failed (${response.status})` };
        }
        this.completeSession(normalizedUrl, response.body.token);
        return { ok: true };
    }

    async oidcConfig(url: string): Promise<{ enabled: boolean; name?: string }> {
        const normalizedUrl = String(url).replace(/\/+$/, '');
        try {
            const response = await fetchJson(`${normalizedUrl}/api/oidc/config`);
            return response.body?.enabled ? { enabled: true, name: response.body.name } : { enabled: false };
        } catch {
            return { enabled: false };
        }
    }

    async oidcDeviceStart(url: string): Promise<any> {
        const normalizedUrl = String(url).replace(/\/+$/, '');
        let response;
        try {
            response = await fetchJson(`${normalizedUrl}/api/oidc/device/start`, { method: 'POST' });
        } catch (err) {
            return { ok: false, error: `Could not reach the server: ${describeFetchError(err)}` };
        }
        if (response.status !== 200 || !response.body?.ok) {
            return { ok: false, error: response.body?.error ?? `Sign-in failed (${response.status})` };
        }
        const { deviceCode, userCode, verificationUri, verificationUriComplete, interval, expiresIn } = response.body;
        const link = verificationUriComplete ?? verificationUri;
        if (/^https?:\/\//i.test(link ?? '')) {
            this.openUrl(link);
        }
        return { ok: true, deviceCode, userCode, link, interval, expiresIn };
    }

    async oidcDevicePoll(url: string, deviceCode: string): Promise<any> {
        const normalizedUrl = String(url).replace(/\/+$/, '');
        let response;
        try {
            response = await fetchJson(`${normalizedUrl}/api/oidc/device/poll`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deviceCode })
            });
        } catch (err) {
            return { ok: false, error: `Could not reach the server: ${describeFetchError(err)}` };
        }
        if (response.status !== 200 || !response.body?.ok) {
            return { ok: false, error: response.body?.error ?? `Sign-in failed (${response.status})` };
        }
        if (response.body.status === 'ok' && response.body.token) {
            return { ok: true, status: 'ok', url: normalizedUrl, token: response.body.token };
        }
        return { ok: true, status: response.body.status };
    }

    async connectOidcDevice(url: string, deviceCode: string): Promise<any> {
        const result = await this.oidcDevicePoll(url, deviceCode);
        if (result.ok && result.status === 'ok') {
            this.completeSession(result.url, result.token);
            return { ok: true, status: 'ok' };
        }
        return result;
    }

    listServers() {
        return this.servers.map(({ url, token, label, isDefault }) => ({
            url,
            label: label ?? serverLabel(url),
            isDefault: Boolean(isDefault),
            active: url === this.active.url,
            signedIn: url === this.active.url || Boolean(token)
        }));
    }

    async switchServer(url: string): Promise<{ ok: true } | { ok: false; error: string }> {
        const target = this.servers.find((s) => s.url === url);
        if (!target) {
            return { ok: false, error: 'Unknown server.' };
        }
        if (!target.token) {
            return { ok: false, error: 'That server is signed out — sign in to it again.' };
        }
        const refresh = await this.refreshServerSession(target.url, target.token);
        if (!refresh.ok) {
            return refresh;
        }
        setDefaultServer(this.servers, url);
        this.saveServers();
        const fresh = this.servers.find((s) => s.url === url);
        if (!fresh) {
            return { ok: false, error: 'Unknown server.' };
        }
        this.active.url = url;
        this.active.token = fresh.token;
        this.emit({ name: 'serverRestartRequested', data: { url } });
        return { ok: true };
    }

    async removeServer(url: string): Promise<{ ok: true } | { ok: false; error: string }> {
        if (url === this.active.url) {
            return { ok: false, error: 'Switch away from this server first.' };
        }
        const target = this.servers.find((s) => s.url === url);
        if (!target) {
            return { ok: false, error: 'Unknown server.' };
        }
        try {
            await fetchJson(`${url}/api/logout`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.token}` },
                body: '{}'
            });
        } catch {
            // Best-effort logout before forgetting the entry.
        }
        const wasDefault = target.isDefault;
        this.servers = this.servers.filter((s) => s.url !== url);
        if (wasDefault && this.servers.length > 0) {
            this.servers[0].isDefault = true;
        }
        this.saveServers();
        return { ok: true };
    }

    async logoutServer(url: string): Promise<{ ok: true } | { ok: false; error: string }> {
        const target = this.servers.find((s) => s.url === url);
        if (!target) {
            return { ok: false, error: 'Unknown server.' };
        }
        try {
            await fetchJson(`${url}/api/logout`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.token}` },
                body: '{}'
            });
        } catch {
            // Best-effort logout; the local token is dropped either way.
        }
        target.token = '';
        this.saveServers();
        if (url === this.active.url) {
            this.active.url = '';
            this.active.token = '';
            this.stopHealthCheck();
            this.syncClose();
            this.pendingSignInUrl = url;
            this.emit({ name: 'serverStatusChanged', data: this.getServerStatus() });
        }
        return { ok: true };
    }

    startSignIn(url: string): { ok: true } | { ok: false; error: string } {
        if (!this.servers.some((s) => s.url === url)) {
            return { ok: false, error: 'Unknown server.' };
        }
        if (url === this.active.url) {
            return { ok: false, error: 'Already signed in to that server.' };
        }
        this.pendingSignInUrl = url;
        return { ok: true };
    }

    takeSignInUrl(): string | null {
        const url = this.pendingSignInUrl;
        this.pendingSignInUrl = null;
        return url;
    }

    setDefaultServer(url: string): { ok: true } | { ok: false; error: string } {
        const found = setDefaultServer(this.servers, url);
        if (found) {
            this.saveServers();
            return { ok: true };
        }
        return { ok: false, error: 'Unknown server.' };
    }

    getServerStatus() {
        const active = this.servers.find((s) => s.url === this.active.url);
        return {
            url: this.active.url || null,
            label: active?.label ?? (this.active.url ? serverLabel(this.active.url) : null),
            reachable: this.reachable
        };
    }

    async getServerHealth(): Promise<any> {
        if (!this.connected) {
            return null;
        }
        try {
            const { status, body } = await fetchJson(`${this.active.url}/api/health`, {
                headers: { Authorization: `Bearer ${this.active.token}` }
            });
            if (status === 200 && body?.ok) {
                this.setReachable(true);
                return body.result;
            }
            return null;
        } catch {
            this.setReachable(false);
            return null;
        }
    }

    async fetchServerUpdateInfo(url = this.active.url): Promise<{ status: number; body: any }> {
        if (!url) {
            throw new Error('Not connected to a server');
        }
        if (this.updateInfoInFlight?.url === url) {
            return this.updateInfoInFlight.promise;
        }
        const promise = fetchJson(`${url}/api/update-info`, { signal: AbortSignal.timeout(5000) }).then(
            (reply) => {
                const version = reply.status === 200 ? reply.body?.serverVersion : null;
                this.knownServerVersion = {
                    url,
                    version: typeof version === 'string' ? version : null,
                    at: Date.now()
                };
                return reply;
            },
            (err) => {
                this.knownServerVersion = { url, version: null, at: Date.now() };
                throw err;
            }
        );
        const entry = { url, promise };
        this.updateInfoInFlight = entry;
        const clear = () => {
            if (this.updateInfoInFlight === entry) {
                this.updateInfoInFlight = null;
            }
        };
        promise.then(clear, clear);
        return promise;
    }

    async getServerUpdateInfo(): Promise<any> {
        if (!this.active.url) {
            return { ok: false, error: 'Not connected to a server' };
        }
        try {
            const { status, body } = await this.fetchServerUpdateInfo(this.active.url);
            if (status !== 200 || typeof body?.serverVersion !== 'string') {
                return { ok: false, error: `The server answered ${status}` };
            }
            return { ok: true, result: body };
        } catch (err) {
            return { ok: false, error: describeFetchError(err) };
        }
    }

    async checkForUpdate(): Promise<{ ok: boolean; result?: any }> {
        if (!this.connected) {
            return { ok: false };
        }
        try {
            const { status, body } = await fetchJson(`${this.active.url}/api/update-check`, {
                headers: { Authorization: `Bearer ${this.active.token}` }
            });
            if (status !== 200 || !body?.ok) {
                return { ok: false };
            }
            return { ok: true, result: body.result };
        } catch {
            return { ok: false };
        }
    }

    private async activeServerVersion(options: { fetchIfStale?: boolean } = {}): Promise<string | null> {
        const url = this.active.url;
        if (!url) {
            return null;
        }
        const known = this.knownServerVersion?.url === url ? this.knownServerVersion : null;
        if (known) {
            const ttl = known.version === null ? SERVER_VERSION_FAILURE_TTL_MS : SERVER_VERSION_TTL_MS;
            if (Date.now() - known.at < ttl || (!options.fetchIfStale && known.version !== null)) {
                return known.version;
            }
        }
        try {
            const { status, body } = await this.fetchServerUpdateInfo(url);
            if (status === 200 && typeof body?.serverVersion === 'string') {
                return body.serverVersion;
            }
        } catch {
            // Unreachable: the server's own protocol close answers it.
        }
        return null;
    }

    private isNewerThanServer(serverVersion: string | null): boolean {
        const ours = majorMinor(this.appVersion);
        const theirs = majorMinor(serverVersion);
        if (!ours || !theirs) {
            return false;
        }
        return ours[0] > theirs[0] || (ours[0] === theirs[0] && ours[1] > theirs[1]);
    }

    async rpc(
        body: string,
        headers: Record<string, string> | undefined,
        options?: { timeoutMs?: number | null }
    ): Promise<any> {
        if (!this.connected) {
            return { transportError: 'refused', error: 'Not connected to a server' };
        }
        if (typeof body !== 'string') {
            return { transportError: 'refused', error: 'RPC body must be a string' };
        }
        const forwarded = forwardedRpcHeaders(headers);
        if (!forwarded) {
            return { transportError: 'refused', error: 'RPC headers must be strings without line breaks' };
        }
        const timeoutMs = rpcTimeoutMs(options?.timeoutMs);
        const url = this.active.url;
        const token = this.active.token;
        if (this.isNewerThanServer(await this.activeServerVersion({ fetchIfStale: false }))) {
            return { ok: false, error: 'versionMismatch' };
        }
        if (this.active.url !== url || this.active.token !== token) {
            return { transportError: 'refused', error: 'The server changed while the request was being checked' };
        }
        try {
            const response = await fetch(`${url}/api/rpc`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                    ...forwarded
                },
                body,
                ...(timeoutMs === null ? {} : { signal: AbortSignal.timeout(timeoutMs) })
            });
            this.setReachable(true);
            return { httpStatus: response.status, body: await response.text() };
        } catch (err) {
            this.setReachable(false);
            return { transportError: classifyRpcFailure(err), error: describeFetchError(err) };
        }
    }

    syncConnect(query: string) {
        void this.openSyncSocket(query);
    }

    private async openSyncSocket(query: string) {
        this.syncClose();
        const generation = this.syncGeneration;
        if (!this.connected || typeof query !== 'string') {
            return;
        }
        const url = this.active.url;
        const token = this.active.token;
        const serverVersion = await this.activeServerVersion();
        if (generation !== this.syncGeneration || this.active.url !== url || this.active.token !== token) {
            return;
        }
        if (this.isNewerThanServer(serverVersion)) {
            this.emit({
                name: 'sync',
                data: { type: 'versionMismatch', query, client: 'newer', serverVersion }
            });
            return;
        }
        const ws = new WsClient(`${url.replace(/^http/, 'ws')}/api/sync?${query}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        const send = (payload: Record<string, unknown>) => {
            if (this.syncSocket === ws) {
                this.emit({ name: 'sync', data: payload });
            }
        };
        ws.on('open', () => send({ type: 'open', query }));
        ws.on('message', (data: any, isBinary: boolean) => {
            if (isBinary || this.syncSocket !== ws) {
                return;
            }
            const text = data.toString();
            this.syncUnacked += text.length;
            send({ type: 'message', data: text });
            if (this.syncUnacked > SYNC_PAUSE_AT && !ws.isPaused) {
                ws.pause();
            }
        });
        ws.on('close', (code: number, reason: any) => {
            send({ type: 'close', query, code, reason: reason?.toString() ?? '' });
            if (this.syncSocket === ws) {
                this.syncSocket = null;
                this.syncUnacked = 0;
            }
        });
        ws.on('error', (err: Error) => {
            this.log('Sync channel error', err);
        });
        this.syncSocket = ws;
        this.syncUnacked = 0;
    }

    syncClose() {
        this.syncGeneration += 1;
        if (this.syncSocket) {
            this.syncSocket.removeAllListeners();
            this.syncSocket.on('error', () => {});
            try {
                this.syncSocket.close();
            } catch {
                // Already closing.
            }
            this.syncSocket = null;
        }
        this.syncUnacked = 0;
    }

    syncAck(bytes: unknown) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
            return;
        }
        this.syncUnacked = Math.max(0, this.syncUnacked - bytes);
        if (this.syncSocket?.isPaused && this.syncUnacked < SYNC_RESUME_BELOW) {
            this.syncSocket.resume();
        }
    }

    async postDevice(route: string, body: unknown): Promise<any> {
        if (!this.connected) {
            return { transportError: 'refused', error: 'Not connected to a server' };
        }
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            return { transportError: 'refused', error: 'A device request body must be an object' };
        }
        try {
            const response = await fetch(`${this.active.url}/api/device/${route}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.active.token}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS)
            });
            this.setReachable(true);
            let reply = null;
            try {
                reply = await response.json();
            } catch {
                // Non-JSON replies carry only a status.
            }
            const retryAfter = Number(response.headers.get('retry-after'));
            return {
                httpStatus: response.status,
                body: reply,
                retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null
            };
        } catch (err) {
            this.setReachable(false);
            return { transportError: classifyRpcFailure(err), error: describeFetchError(err) };
        }
    }
}
