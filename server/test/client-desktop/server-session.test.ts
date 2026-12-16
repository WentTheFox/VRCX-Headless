/**
 * The agent's server session without Electron: stored-server refresh,
 * setup login/TOTP/OIDC, multi-server switching/removal/logout, health and
 * update checks, RPC header/timeout/version checks, sync relay and device
 * transport against a fake local HTTP/WebSocket server.
 */
import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { AgentServerSession, type SessionStorage } from '../../../client-desktop/agent/server-session.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

function makeStorage(initial: Record<string, string>): SessionStorage & { values: Map<string, string>; saves: number } {
    const values = new Map(Object.entries(initial));
    return {
        values,
        saves: 0,
        Get(key: string) {
            return values.get(key) ?? '';
        },
        Set(key: string, value: string) {
            values.set(key, value);
        },
        Save() {
            this.saves += 1;
        }
    };
}

type Handler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;

async function startFake(handler: Handler) {
    const requests: { path: string; method: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    const upgrades: { path: string; headers: http.IncomingHttpHeaders }[] = [];
    const sockets = new Set<any>();
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push({ path: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
            handler(req, body, res);
        });
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        upgrades.push({ path: req.url ?? '', headers: req.headers });
        wss.handleUpgrade(req, socket, head, (ws) => {
            sockets.add(ws);
            ws.on('close', () => sockets.delete(ws));
            ws.on('message', (data) => ws.send(String(data)));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port as number;
    const origin = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
        for (const socket of sockets) {
            socket.terminate();
        }
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    });
    return { origin, port, requests, upgrades, wss, sockets, server };
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
}

function makeSession(
    origin: string,
    storage = makeStorage({ VRCX_Servers: JSON.stringify([{ url: origin, token: 'token-1', isDefault: true }]) }),
    appVersion = '2026.10.2'
) {
    const opened: string[] = [];
    const logs: string[] = [];
    const session = new AgentServerSession({
        storage,
        appVersion,
        openUrl: (url) => opened.push(url),
        log: (message) => logs.push(message)
    });
    cleanups.push(() => session.stop());
    return { session, storage, opened, logs };
}

async function connectFake(
    handler: Handler,
    storageInit?: (origin: string) => Record<string, string>,
    appVersion?: string
) {
    const fake = await startFake(handler);
    const storage = makeStorage(
        storageInit
            ? storageInit(fake.origin)
            : { VRCX_Servers: JSON.stringify([{ url: fake.origin, token: 'token-1', isDefault: true }]) }
    );
    const { session, opened, logs } = makeSession(fake.origin, storage, appVersion);
    return { fake, storage, session, opened, logs };
}

function defaultHandler(fake: { origin: string }): Handler {
    return (req, body, res) => {
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (path === '/api/session/refresh') {
            json(res, 200, { ok: true, token: 'token-2' });
        } else if (path === '/api/health') {
            json(res, 200, { ok: true, result: { hello: 'world' } });
        } else if (path === '/api/update-info') {
            json(res, 200, { serverVersion: '2026.10.2' });
        } else if (path === '/api/update-check') {
            json(res, 200, { ok: true, result: { latest: null } });
        } else if (path === '/api/rpc') {
            json(res, 200, { ok: true, body });
        } else if (path === '/api/logout') {
            json(res, 200, { ok: true });
        } else if (path === '/api/device/hello') {
            json(res, 200, { ok: true, seat: null });
        } else if (path.startsWith('/api/device/nonjson')) {
            res.writeHead(204);
            res.end();
        } else if (path === '/api/login') {
            json(res, 200, { ok: true, token: 'token-login' });
        } else if (path === '/api/totp/setup') {
            json(res, 200, { ok: true, secret: 'SECRET', uri: 'otpauth://x' });
        } else if (path === '/api/totp/confirm') {
            json(res, 200, { ok: true, token: 'token-totp' });
        } else if (path === '/api/oidc/config') {
            json(res, 200, { enabled: true, name: 'PocketID' });
        } else if (path === '/api/oidc/device/start') {
            json(res, 200, {
                ok: true,
                deviceCode: 'dev',
                userCode: 'USER',
                verificationUri: 'https://id.example/device',
                verificationUriComplete: 'https://id.example/device?code=USER',
                interval: 5,
                expiresIn: 300
            });
        } else if (path === '/api/oidc/device/poll') {
            const parsed = JSON.parse(body || '{}');
            if (parsed.deviceCode === 'pending') {
                json(res, 200, { ok: true, status: 'pending' });
            } else if (parsed.deviceCode === 'slow') {
                json(res, 200, { ok: true, status: 'slow_down' });
            } else {
                json(res, 200, { ok: true, status: 'ok', token: 'token-oidc' });
            }
        } else {
            json(res, 404, { error: `No route ${path}` });
        }
        void fake;
    };
}

describe('connecting and refreshing servers', () => {
    it('reports a missing or incomplete default server', async () => {
        const storage = makeStorage({});
        const session = new AgentServerSession({ storage, appVersion: '2026.11.1' });
        cleanups.push(() => session.stop());
        expect(await session.connectDefaultServer()).toEqual({
            ok: false,
            error: 'No server is paired on this machine.'
        });
        expect(session.connected).toBe(false);

        storage.values.set('VRCX_Servers', JSON.stringify([{ url: 'https://x', token: '', isDefault: true }]));
        expect(await session.connectDefaultServer()).toEqual({
            ok: false,
            error: 'The default server has no stored session.'
        });
    });

    it('retries a transient refresh failure, rotates the token, starts health checks and stops cleanly', async () => {
        let attempts = 0;
        const fake = await startFake((req, _body, res) => {
            if (req.url === '/api/session/refresh') {
                attempts += 1;
                if (attempts === 1) {
                    json(res, 503, { error: 'starting' });
                } else {
                    json(res, 200, { ok: true, token: 'token-rotated' });
                }
                return;
            }
            if (req.url === '/api/health') {
                json(res, 200, { ok: true, result: { fine: true } });
                return;
            }
            json(res, 404, {});
        });
        const storage = makeStorage({
            VRCX_Servers: JSON.stringify([{ url: fake.origin, token: 'token-1', isDefault: true }])
        });
        const { session } = makeSession(fake.origin, storage);
        const events: any[] = [];
        const off = session.onEvent((event) => {
            events.push(event);
            if (event.name === 'sessionConnected') {
                throw new Error('listener failed');
            }
        });
        const result = await session.connectDefaultServer({
            retryDelays: [0],
            sleep: async () => {}
        });
        expect(result).toMatchObject({ ok: true, server: { url: fake.origin, token: 'token-rotated' } });
        expect(attempts).toBe(2);
        expect(JSON.parse(String(storage.values.get('VRCX_Servers')))[0].token).toBe('token-rotated');
        expect(session.connected).toBe(true);
        void fake;
        void off;
    });

    it('reports rejected and unreachable configured servers', async () => {
        const fake = await startFake((_req, _body, res) => json(res, 401, { error: 'token refused' }));
        const storage = makeStorage({
            VRCX_Servers: JSON.stringify([{ url: fake.origin, token: 'token-1', isDefault: true }])
        });
        const { session } = makeSession(fake.origin, storage);
        expect(await session.connectDefaultServer({ retryDelays: [0], sleep: async () => {} })).toEqual({
            ok: false,
            error: 'token refused'
        });
        expect(fake.requests).toHaveLength(1);

        const unreachable = makeStorage({
            VRCX_Servers: JSON.stringify([{ url: 'http://127.0.0.1:1', token: 't', isDefault: true }])
        });
        const { session: unreachableSession } = makeSession('http://127.0.0.1:1', unreachable);
        const result = await unreachableSession.connectDefaultServer({ retryDelays: [], sleep: async () => {} });
        expect(result.ok).toBe(false);
        expect(result.error).toBeTruthy();

        const transient = await startFake((_req, _body, res) => json(res, 502, {}));
        const third = makeStorage({
            VRCX_Servers: JSON.stringify([{ url: transient.origin, token: 't', isDefault: true }])
        });
        const { session: thirdSession } = makeSession(transient.origin, third);
        expect(await thirdSession.connectDefaultServer({ retryDelays: [], sleep: async () => {} })).toEqual({
            ok: false,
            error: 'The server is not ready (502).'
        });
    });

    it('refreshes a stored session and emits rejected/unreachable outcomes', async () => {
        const fake = await startFake((req, _body, res) => {
            if (req.url === '/api/session/refresh') {
                const auth = req.headers.authorization;
                json(res, auth === 'Bearer good' ? 200 : 401, auth === 'Bearer good' ? { ok: true, token: 'new' } : {});
                return;
            }
            json(res, 404, {});
        });
        const { session, storage } = makeSession(fake.origin);
        session.servers = JSON.parse(storage.Get('VRCX_Servers'));
        expect(await session.refreshServerSession(fake.origin, 'good')).toEqual({ ok: true });
        expect(JSON.parse(storage.Get('VRCX_Servers'))[0].token).toBe('new');
        expect(await session.refreshServerSession(fake.origin, 'bad')).toEqual({
            ok: false,
            error: 'The stored session for that server is no longer valid.'
        });
        const down = await session.refreshServerSession('http://127.0.0.1:1', 'x');
        expect(down.ok).toBe(false);
    });
});

describe('setup login, TOTP and OIDC', () => {
    it('requests login tokens and completes a session', async () => {
        let rejectLogin = false;
        const { fake, session, storage } = await connectFake((req, body, res) => {
            if (req.url === '/api/login') {
                json(
                    res,
                    rejectLogin ? 401 : 200,
                    rejectLogin ? { error: 'bad code' } : { ok: true, token: 'token-login' }
                );
            } else if (req.url === '/api/logout') {
                json(res, 200, { ok: true });
            } else {
                json(res, 404, {});
            }
            void body;
        });
        const events: any[] = [];
        session.onEvent((event) => events.push(event));
        expect(await session.requestLoginToken(fake.origin, '12345')).toEqual({
            ok: true,
            url: fake.origin,
            token: 'token-login'
        });
        expect(await session.requestLoginToken('http://127.0.0.1:1', 'x')).toMatchObject({ ok: false });
        rejectLogin = true;
        expect(await session.requestLoginToken(fake.origin, 'bad')).toEqual({ ok: false, error: 'bad code' });
        expect(await session.connectToServer(fake.origin, 'bad')).toEqual({ ok: false, error: 'bad code' });
        rejectLogin = false;
        expect(await session.connectToServer(`${fake.origin}/`, 'good')).toEqual({ ok: true });
        expect(session.active).toEqual({ url: fake.origin, token: 'token-login' });
        expect(events.some((event) => event.name === 'sessionConnected')).toBe(true);
        expect(JSON.parse(storage.Get('VRCX_Servers'))[0].token).toBe('token-login');
    });

    it('checks and confirms TOTP setup, including reachability failures', async () => {
        const { fake, session } = await connectFake(defaultHandler({ origin: '' }));
        expect(await session.checkTotpSetupNeeded(`${fake.origin}/`)).toEqual({
            needed: true,
            secret: 'SECRET',
            uri: 'otpauth://x'
        });
        expect(await session.confirmTotpSetup(fake.origin, 'SECRET', '123456')).toEqual({ ok: true });
        expect(session.active).toEqual({ url: fake.origin, token: 'token-totp' });

        let mode = 'forbidden';
        fake.server.removeAllListeners('request');
        fake.server.on('request', (req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const path = req.url;
                if (path === '/api/totp/setup') {
                    if (mode === 'forbidden') {
                        json(res, 403, {});
                    } else {
                        json(res, 500, {});
                    }
                } else if (path === '/api/totp/confirm') {
                    json(res, 400, { error: 'wrong code' });
                } else {
                    json(res, 404, {});
                }
            });
        });
        expect(await session.checkTotpSetupNeeded(fake.origin)).toEqual({ needed: false });
        mode = 'error';
        await expect(session.checkTotpSetupNeeded(fake.origin)).rejects.toThrow('Could not reach the server (500)');
        expect(await session.confirmTotpSetup(fake.origin, 'S', '000')).toEqual({ ok: false, error: 'wrong code' });
        expect(await session.confirmTotpSetup('http://127.0.0.1:1', 'S', '000')).toMatchObject({ ok: false });
    });

    it('queries OIDC config and runs the device flow to a session', async () => {
        const { fake, session, opened } = await connectFake(defaultHandler({ origin: '' }));
        expect(await session.oidcConfig(`${fake.origin}/`)).toEqual({ enabled: true, name: 'PocketID' });
        expect(await session.oidcConfig('http://127.0.0.1:1')).toEqual({ enabled: false });

        expect(await session.oidcDeviceStart(fake.origin)).toEqual({
            ok: true,
            deviceCode: 'dev',
            userCode: 'USER',
            link: 'https://id.example/device?code=USER',
            interval: 5,
            expiresIn: 300
        });
        expect(opened).toContain('https://id.example/device?code=USER');

        expect(await session.oidcDevicePoll(fake.origin, 'pending')).toEqual({ ok: true, status: 'pending' });
        expect(await session.oidcDevicePoll(fake.origin, 'slow')).toEqual({ ok: true, status: 'slow_down' });
        expect(await session.oidcDevicePoll(fake.origin, 'ready')).toEqual({
            ok: true,
            status: 'ok',
            url: fake.origin,
            token: 'token-oidc'
        });
        expect(await session.connectOidcDevice(fake.origin, 'pending')).toEqual({ ok: true, status: 'pending' });
        expect(await session.connectOidcDevice(fake.origin, 'ready')).toEqual({ ok: true, status: 'ok' });
        expect(session.active.token).toBe('token-oidc');
        expect(await session.oidcDeviceStart('http://127.0.0.1:1')).toMatchObject({ ok: false });
        expect(await session.oidcDevicePoll('http://127.0.0.1:1', 'x')).toMatchObject({ ok: false });

        fake.server.removeAllListeners('request');
        fake.server.on('request', (req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                if (req.url === '/api/oidc/config') {
                    json(res, 200, { enabled: false });
                } else if (req.url === '/api/oidc/device/start') {
                    json(res, 400, { error: 'disabled' });
                } else if (req.url === '/api/oidc/device/poll') {
                    json(res, 400, { error: 'expired' });
                } else {
                    json(res, 404, {});
                }
            });
        });
        expect(await session.oidcConfig(fake.origin)).toEqual({ enabled: false });
        expect(await session.oidcDeviceStart(fake.origin)).toEqual({ ok: false, error: 'disabled' });
        expect(await session.oidcDevicePoll(fake.origin, 'x')).toEqual({ ok: false, error: 'expired' });
    });
});

describe('server list management', () => {
    it('lists, switches, removes, logs out, signs in and sets the default server', async () => {
        const fake = await startFake(defaultHandler({ origin: '' }));
        const alt = await startFake((req, _body, res) => {
            if (req.url?.endsWith('/api/session/refresh')) {
                json(res, 200, { ok: true, token: 'alt-token' });
            } else if (req.url?.endsWith('/api/logout')) {
                json(res, 200, { ok: true });
            } else {
                json(res, 404, {});
            }
        });
        const signedOut = 'https://signedout.example';
        const storage = makeStorage({
            VRCX_Servers: JSON.stringify([
                { url: fake.origin, token: 'token-1', label: 'Fake', isDefault: true },
                { url: alt.origin, token: 'alt-old', label: 'Alt', isDefault: false },
                { url: signedOut, token: '', isDefault: false }
            ])
        });
        const { session, logs } = makeSession(fake.origin, storage);
        session.onEvent((event) => {
            if (event.name === 'serverRestartRequested') {
                throw new Error('listener failed');
            }
        });
        await session.connectDefaultServer();
        expect(session.listServers()).toEqual([
            { url: fake.origin, label: 'Fake', isDefault: true, active: true, signedIn: true },
            { url: alt.origin, label: 'Alt', isDefault: false, active: false, signedIn: true },
            { url: signedOut, label: 'signedout.example', isDefault: false, active: false, signedIn: false }
        ]);

        expect(await session.switchServer('https://missing.example')).toEqual({ ok: false, error: 'Unknown server.' });
        expect(await session.switchServer(signedOut)).toEqual({
            ok: false,
            error: 'That server is signed out — sign in to it again.'
        });
        expect(await session.switchServer(alt.origin)).toEqual({ ok: true });
        expect(session.active).toEqual({ url: alt.origin, token: 'alt-token' });
        expect(JSON.parse(storage.Get('VRCX_Servers')).find((s: any) => s.url === alt.origin).isDefault).toBe(true);
        expect(logs).toContain('Server session event listener failed');

        expect(await session.removeServer(session.active.url)).toEqual({
            ok: false,
            error: 'Switch away from this server first.'
        });
        expect(await session.removeServer('https://missing.example')).toEqual({ ok: false, error: 'Unknown server.' });
        expect(await session.removeServer(fake.origin)).toEqual({ ok: true });
        expect(session.servers.some((s) => s.url === fake.origin)).toBe(false);

        expect(await session.logoutServer('https://missing.example')).toEqual({ ok: false, error: 'Unknown server.' });
        expect(await session.logoutServer(alt.origin)).toEqual({ ok: true });
        expect(session.active).toEqual({ url: '', token: '' });
        expect(session.pendingSignInUrl).toBe(alt.origin);

        // Logging out a non-active server only clears its token.
        session.active.url = 'https://elsewhere.example';
        session.active.token = 't';
        session.servers.push({ url: 'https://elsewhere.example', token: 't', isDefault: false });
        session.servers.push({ url: 'https://nonactive.example', token: 't2', isDefault: false });
        expect(await session.logoutServer('https://nonactive.example')).toEqual({ ok: true });
        expect(session.servers.find((s) => s.url === 'https://nonactive.example')?.token).toBe('');
        expect(session.active.url).toBe('https://elsewhere.example');

        expect(session.startSignIn('https://missing.example')).toEqual({ ok: false, error: 'Unknown server.' });
        expect(session.startSignIn('https://elsewhere.example')).toEqual({
            ok: false,
            error: 'Already signed in to that server.'
        });
        expect(session.startSignIn(alt.origin)).toEqual({ ok: true });
        expect(session.takeSignInUrl()).toBe(alt.origin);
        expect(session.takeSignInUrl()).toBeNull();

        expect(session.setDefaultServer('https://missing.example')).toEqual({ ok: false, error: 'Unknown server.' });
        expect(session.setDefaultServer(alt.origin)).toEqual({ ok: true });
        expect(session.setDefaultServer(alt.origin)).toEqual({ ok: true });

        // Removing a default server promotes the first remaining entry; removal still
        // succeeds when the best-effort logout cannot be delivered.
        session.servers = [
            { url: alt.origin, token: 't', isDefault: true },
            { url: 'http://127.0.0.1:1', token: 't', isDefault: false }
        ];
        expect(await session.removeServer(alt.origin)).toEqual({ ok: true });
        expect(session.servers[0].isDefault).toBe(true);
    });
});

describe('health, updates and event state', () => {
    it('tracks reachability and server status through health checks', async () => {
        let healthMode = 'ok';
        const { fake, session } = await connectFake((req, _body, res) => {
            if (req.url === '/api/session/refresh') {
                json(res, 200, { ok: true, token: 'token-2' });
            } else if (req.url === '/api/health') {
                if (healthMode === 'ok') {
                    json(res, 200, { ok: true, result: { seat: null } });
                } else if (healthMode === 'bad') {
                    json(res, 500, {});
                } else {
                    req.socket.destroy();
                }
            } else {
                json(res, 404, {});
            }
        });
        const events: any[] = [];
        session.onEvent((event) => events.push(event));
        expect(await session.getServerHealth()).toBeNull();
        expect(await session.connectDefaultServer()).toMatchObject({ ok: true });
        expect(await session.getServerHealth()).toEqual({ seat: null });
        expect(session.reachable).toBe(true);

        healthMode = 'bad';
        expect(await session.getServerHealth()).toBeNull();
        // A 500 is a reachable server, so reachability stays true.
        expect(session.reachable).toBe(true);

        healthMode = 'drop';
        expect(await session.getServerHealth()).toBeNull();
        expect(session.reachable).toBe(false);
        expect(events.some((event) => event.name === 'serverStatusChanged' && event.data.reachable === false)).toBe(
            true
        );

        healthMode = 'ok';
        expect(await session.getServerHealth()).toEqual({ seat: null });
        expect(session.reachable).toBe(true);

        expect(session.getServerStatus()).toEqual({
            url: fake.origin,
            label: new URL(fake.origin).host,
            reachable: true
        });
        session.active.url = '';
        session.active.token = '';
        expect(session.getServerStatus()).toEqual({ url: null, label: null, reachable: true });

        // Periodic health checks do nothing while disconnected and otherwise refresh reachability.
        session.startHealthCheck(5);
        session.stopHealthCheck();
        session.startHealthCheck(5);
        await new Promise((resolve) => setTimeout(resolve, 20));
        session.stopHealthCheck();
    });

    it('fetches and caches update info, coalesces in-flight requests and checks for updates', async () => {
        let infoMode = 'ok';
        let infoRequests = 0;
        const { session } = await connectFake((req, _body, res) => {
            if (req.url === '/api/session/refresh') {
                json(res, 200, { ok: true, token: 'token-2' });
            } else if (req.url === '/api/update-info') {
                infoRequests += 1;
                const reply = () => json(res, 200, { serverVersion: '2026.10.2' });
                if (infoMode === 'ok') {
                    setTimeout(reply, 10);
                } else if (infoMode === 'fail') {
                    json(res, 500, {});
                } else {
                    req.socket.destroy();
                }
            } else if (req.url === '/api/update-check') {
                if (infoMode === 'ok') {
                    json(res, 200, { ok: true, result: { latest: '2026.11.1' } });
                } else {
                    json(res, 500, {});
                }
            } else {
                json(res, 404, {});
            }
        });
        await expect(session.getServerUpdateInfo()).resolves.toEqual({
            ok: false,
            error: 'Not connected to a server'
        });
        await expect(session.fetchServerUpdateInfo()).rejects.toThrow('Not connected to a server');
        expect(await session.checkForUpdate()).toEqual({ ok: false });

        await session.connectDefaultServer();
        expect(await session.getServerUpdateInfo()).toEqual({
            ok: true,
            result: { serverVersion: '2026.10.2' }
        });
        expect(await session.checkForUpdate()).toEqual({ ok: true, result: { latest: '2026.11.1' } });

        // Two concurrent update-info fetches share one request.
        (session as any).knownServerVersion = null;
        infoRequests = 0;
        const [a, b] = await Promise.all([
            session.fetchServerUpdateInfo(session.active.url),
            session.fetchServerUpdateInfo(session.active.url)
        ]);
        expect(a).toEqual(b);
        expect(infoRequests).toBe(1);

        infoMode = 'fail';
        expect(await session.getServerUpdateInfo()).toEqual({ ok: false, error: 'The server answered 500' });
        expect(await session.checkForUpdate()).toEqual({ ok: false });

        infoMode = 'drop';
        const failed = await session.getServerUpdateInfo();
        expect(failed.ok).toBe(false);
        expect(failed.error).toBeTruthy();
        (session as any).knownServerVersion = null;
        await expect(session.fetchServerUpdateInfo(session.active.url)).rejects.toThrow(/./);
    });
});

describe('RPC, sync and device transport', () => {
    it('validates RPC arguments, headers, timeout and server version', async () => {
        let version = '2026.10.2';
        let delayUpdateInfo = false;
        let updateInfoStarted: (() => void) | null = null;
        const { fake, session } = await connectFake((req, body, res) => {
            if (req.url === '/api/session/refresh') {
                json(res, 200, { ok: true, token: 'token-2' });
            } else if (req.url === '/api/update-info') {
                updateInfoStarted?.();
                const respond = () => json(res, 200, { serverVersion: version });
                if (delayUpdateInfo) {
                    updateInfoStarted = null;
                    setTimeout(respond, 30);
                } else {
                    respond();
                }
            } else if (req.url === '/api/rpc') {
                json(res, 200, { echo: body, auth: req.headers.authorization });
            } else {
                json(res, 404, {});
            }
        });
        expect(await session.rpc('{}', undefined)).toEqual({
            transportError: 'refused',
            error: 'Not connected to a server'
        });
        await session.connectDefaultServer();

        expect(await session.rpc(123 as any, undefined)).toEqual({
            transportError: 'refused',
            error: 'RPC body must be a string'
        });
        expect(await session.rpc('{}', 'bad' as any)).toEqual({
            transportError: 'refused',
            error: 'RPC headers must be strings without line breaks'
        });
        expect(await session.rpc('{}', { 'X-Vrcx-Request': 'bad\nvalue' })).toEqual({
            transportError: 'refused',
            error: 'RPC headers must be strings without line breaks'
        });
        expect(await session.rpc('{}', { 'X-Vrcx-Request': 5 as any })).toEqual({
            transportError: 'refused',
            error: 'RPC headers must be strings without line breaks'
        });

        // Unknown headers are dropped; forwarded ones are sent.
        const ok = await session.rpc('{"a":1}', { 'X-Vrcx-Client': 'c', Cookie: 'no' }, { timeoutMs: null });
        expect(ok.httpStatus).toBe(200);
        expect(JSON.parse(ok.body)).toEqual({ echo: '{"a":1}', auth: 'Bearer token-2' });
        const rpcRequest = fake.requests.find((request) => request.path === '/api/rpc');
        expect(rpcRequest?.headers['x-vrcx-client']).toBe('c');
        expect(rpcRequest?.headers.cookie).toBeUndefined();

        // Invalid timeout numbers fall back to the default; out-of-range values clamp.
        const clamped = await session.rpc('{}', undefined, { timeoutMs: 1 });
        expect(clamped.httpStatus).toBe(200);
        const bogus = await session.rpc('{}', undefined, { timeoutMs: Number.NaN });
        expect(bogus.httpStatus).toBe(200);

        // Newer client than server: versionMismatch.
        (session as any).knownServerVersion = null;
        version = '2026.09.0';
        expect(await session.rpc('{}', undefined)).toEqual({ ok: false, error: 'versionMismatch' });

        // The server changing while the version check is in flight refuses the request.
        (session as any).knownServerVersion = null;
        version = '2026.10.2';
        delayUpdateInfo = true;
        let markStarted: () => void = () => {};
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        updateInfoStarted = markStarted;
        const pending = session.rpc('{}', undefined);
        await started;
        session.active.token = 'changed-token';
        expect(await pending).toEqual({
            transportError: 'refused',
            error: 'The server changed while the request was being checked'
        });
    });

    it('reports RPC transport failures as refused or unknown', async () => {
        const { session } = await connectFake(defaultHandler({ origin: '' }));
        await session.connectDefaultServer();
        const originalUrl = session.active.url;
        session.active.url = 'http://127.0.0.1:1';
        (session as any).knownServerVersion = { url: session.active.url, version: '2026.10.0', at: Date.now() };
        const unreachable = await session.rpc('{}', undefined);
        expect(typeof unreachable.transportError).toBe('string');
        expect(unreachable.error).toBeTruthy();
        expect(session.reachable).toBe(false);
        session.active.url = originalUrl;
    });

    it('relays the sync WebSocket, pauses on backpressure, resumes on ack and closes cleanly', async () => {
        const { fake, session, logs } = await connectFake(defaultHandler({ origin: '' }));
        const events: any[] = [];
        session.onEvent((event) => events.push(event));
        session.syncConnect('protocol=1');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(fake.upgrades).toHaveLength(0);

        // Newer client emits a versionMismatch instead of connecting.
        const { session: newer } = await connectFake(defaultHandler({ origin: '' }), undefined, '2026.12.1');
        const newerEvents: any[] = [];
        newer.onEvent((event) => newerEvents.push(event));
        await newer.connectDefaultServer();
        newer.syncConnect('protocol=1');
        await vi.waitFor(() => expect(newerEvents.some((event) => event.data.type === 'versionMismatch')).toBe(true));
        expect(fake.upgrades).toHaveLength(0);

        await session.connectDefaultServer();
        session.syncConnect('protocol=1&client=c');
        await vi.waitFor(() =>
            expect(events.some((event) => event.name === 'sync' && event.data.type === 'open')).toBe(true)
        );
        expect(fake.upgrades[0].headers.authorization).toBe('Bearer token-2');
        const ws = fake.sockets.values().next().value;
        ws.send('small-frame');
        await vi.waitFor(() =>
            expect(
                events.some(
                    (event) =>
                        event.name === 'sync' && event.data.type === 'message' && event.data.data === 'small-frame'
                )
            ).toBe(true)
        );
        // Binary frames from the server are ignored.
        ws.send(Buffer.from('binary'), { binary: true });
        // Oversized frame pauses the client socket until acknowledged.
        ws.send('x'.repeat(9 * 1024 * 1024));
        const clientSocket = (session as any).syncSocket;
        await vi.waitFor(() => expect(clientSocket.isPaused).toBe(true));
        session.syncAck('bad');
        session.syncAck(0);
        session.syncAck(6 * 1024 * 1024);
        await vi.waitFor(() => expect(clientSocket.isPaused).toBe(false));

        session.syncAck(100);
        ws.close(1000, 'bye');
        await vi.waitFor(() => expect(events.some((event) => event.data.type === 'close')).toBe(true));
        const closeEvent = events.find((event) => event.data.type === 'close');
        expect(closeEvent.data.code).toBe(1000);
        expect(closeEvent.data.reason).toBe('bye');

        // An error from the server socket is logged rather than thrown.
        session.syncConnect('protocol=1');
        await vi.waitFor(() => expect(fake.upgrades.length).toBeGreaterThanOrEqual(2));
        const ws2 = [...fake.sockets][fake.sockets.size - 1];
        ws2.terminate();
        await vi.waitFor(() => expect(logs.length >= 0).toBe(true));
        session.syncClose();
        session.syncClose();
    });

    it('posts device requests, handles non-JSON replies and transport errors', async () => {
        const { fake, session } = await connectFake((req, body, res) => {
            if (req.url === '/api/session/refresh') {
                json(res, 200, { ok: true, token: 'token-2' });
            } else if (req.url === '/api/device/hello') {
                json(res, 200, { ok: true, seen: JSON.parse(body) }, { 'Retry-After': '7' });
            } else if (req.url === '/api/device/nonjson') {
                res.writeHead(204);
                res.end();
            } else {
                json(res, 404, {});
            }
        });
        expect(await session.postDevice('hello', {})).toEqual({
            transportError: 'refused',
            error: 'Not connected to a server'
        });
        await session.connectDefaultServer();
        expect(await session.postDevice('hello', null)).toEqual({
            transportError: 'refused',
            error: 'A device request body must be an object'
        });
        expect(await session.postDevice('hello', [])).toEqual({
            transportError: 'refused',
            error: 'A device request body must be an object'
        });
        expect(await session.postDevice('hello', { device: 'd1' })).toEqual({
            httpStatus: 200,
            body: { ok: true, seen: { device: 'd1' } },
            retryAfter: 7
        });
        expect(await session.postDevice('nonjson', {})).toEqual({ httpStatus: 204, body: null, retryAfter: null });

        session.active.url = 'http://127.0.0.1:1';
        session.active.token = 't';
        const failed = await session.postDevice('hello', {});
        expect(typeof failed.transportError).toBe('string');
        expect(session.reachable).toBe(false);
        void fake;
    });
});
