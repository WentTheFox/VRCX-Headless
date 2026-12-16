/**
 * The agent's loopback UI bridge (Phase 2): the token/cookie/origin gate,
 * static renderer and setup serving with the injected preload script, the
 * invoke endpoint, and the bridge backend over a real fake server (RPC,
 * sync relay, health/update, setup login, native interop, LogWatcher proxy).
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsWebSocket, WebSocketServer } from 'ws';

import { startAgentBridge, type AgentBridge, type BridgeBackend } from '../../../client-desktop/agent/bridge.ts';
import { BRIDGE_PRELOAD_SCRIPT } from '../../../client-desktop/agent/bridge-preload.ts';
import { createBridgeBackend } from '../../../client-desktop/agent/bridge-backend.ts';
import { AgentServerSession } from '../../../client-desktop/agent/server-session.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

function storageOf(initial: Record<string, string>) {
    const values = new Map(Object.entries(initial));
    return {
        values,
        saves: 0,
        Get: (key: string) => values.get(key) ?? '',
        Set: (key: string, value: string) => void values.set(key, value),
        Save() {
            this.saves += 1;
        }
    };
}

function tempDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-bridge-'));
    const staticRoot = path.join(root, 'vrcx', 'build', 'html');
    const setupRoot = path.join(root, 'vrcx', 'client-desktop');
    const vrcxRoot = path.join(root, 'vrcx');
    fs.mkdirSync(path.join(staticRoot, 'assets'), { recursive: true });
    fs.mkdirSync(setupRoot, { recursive: true });
    fs.mkdirSync(path.join(vrcxRoot, 'node_modules', 'qrcode-generator', 'dist'), { recursive: true });
    fs.writeFileSync(
        path.join(staticRoot, 'index.html'),
        '<!doctype html><html><head><title>VRCX</title></head><body><script type="module" src="/assets/app.js"></script></body></html>'
    );
    fs.writeFileSync(path.join(staticRoot, 'assets', 'app.js'), 'console.log("app");');
    fs.writeFileSync(
        path.join(setupRoot, 'setup.html'),
        '<!doctype html><html><body><script type="module" src="./setup.js"></script></body></html>'
    );
    fs.writeFileSync(path.join(setupRoot, 'setup.js'), 'console.log("setup");');
    fs.writeFileSync(path.join(vrcxRoot, 'node_modules', 'qrcode-generator', 'dist', 'qrcode.js'), 'var qrcode = {};');
    return { root, staticRoot, setupRoot, vrcxRoot };
}

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = check();
        if (value) {
            return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for bridge result');
}

function cookieFrom(response: Response): string {
    const header = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? '';
    return header.split(';')[0];
}

async function openBridgeSocket(bridge: AgentBridge, headers: Record<string, string> = {}) {
    return new WsWebSocket(`${bridge.origin.replace(/^http/, 'ws')}/__agent/ws`, {
        headers: { Cookie: `vrcx_agent=${bridge.token}`, Origin: bridge.origin, ...headers }
    });
}

async function expectSocketRejected(bridge: AgentBridge, headers: Record<string, string>) {
    await new Promise<void>((resolve, reject) => {
        const socket = new WsWebSocket(`${bridge.origin.replace(/^http/, 'ws')}/__agent/ws`, {
            headers: { Cookie: `vrcx_agent=${bridge.token}`, ...headers }
        });
        socket.on('open', () => {
            socket.close();
            reject(new Error('Socket unexpectedly opened'));
        });
        socket.on('error', () => resolve());
    });
}

function makeStaticBackend(): BridgeBackend & { emitEvent(name: string, data: unknown): void } {
    const listeners = new Set<(name: string, data: unknown) => void>();
    return {
        emitEvent(name, data) {
            for (const listener of listeners) {
                listener(name, data);
            }
        },
        onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        async invoke(method, args) {
            if (method === 'echo') {
                return { args };
            }
            if (method === 'fail') {
                throw new Error('backend failed');
            }
            return undefined;
        }
    };
}

describe('the loopback bridge', () => {
    it('requires the run token and cookie, injects the preload script and serves the app and setup pages safely', async () => {
        const dirs = tempDirs();
        cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));
        const backend = makeStaticBackend();
        const bridge = await startAgentBridge({
            backend,
            staticRoot: dirs.staticRoot,
            setupRoot: dirs.setupRoot,
            vrcxRoot: dirs.vrcxRoot,
            port: 0,
            token: 'run-token'
        });
        cleanups.push(() => bridge.close());
        expect(bridge.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

        expect((await fetch(`${bridge.origin}/`)).status).toBe(401);
        expect((await fetch(`${bridge.origin}/?token=wrong`)).status).toBe(401);

        const login = await fetch(`${bridge.origin}/?token=run-token`, { redirect: 'manual' });
        expect(login.status).toBe(302);
        expect(login.headers.get('location')).toBe('/');
        const cookie = cookieFrom(login);
        expect(cookie).toBe('vrcx_agent=run-token');
        expect(login.headers.get('set-cookie')).toMatch(/HttpOnly/);
        expect(login.headers.get('set-cookie')).toMatch(/SameSite=Strict/);

        const page = await fetch(`${bridge.origin}/`, { headers: { Cookie: cookie } });
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain('<script src="/__agent/preload.js"></script>');
        expect(html.indexOf('/__agent/preload.js')).toBeLessThan(html.indexOf('/assets/app.js'));

        const app = await fetch(`${bridge.origin}/assets/app.js`, { headers: { Cookie: cookie } });
        expect(app.status).toBe(200);
        expect(await app.text()).toContain('console.log("app")');

        const preload = await fetch(`${bridge.origin}/__agent/preload.js`, { headers: { Cookie: cookie } });
        expect(preload.status).toBe(200);
        expect(await preload.text()).toContain('window.vrcxDesktopAgent');

        const setup = await fetch(`${bridge.origin}/setup/?token=run-token`, { redirect: 'manual' });
        expect(setup.status).toBe(302);
        expect(setup.headers.get('location')).toBe('/setup/');
        const setupPage = await fetch(`${bridge.origin}/setup/`, { headers: { Cookie: cookie } });
        expect(await setupPage.text()).toContain('/__agent/preload.js');
        expect((await fetch(`${bridge.origin}/setup.js`, { headers: { Cookie: cookie } })).status).toBe(200);
        expect(
            (
                await fetch(`${bridge.origin}/node_modules/qrcode-generator/dist/qrcode.js`, {
                    headers: { Cookie: cookie }
                })
            ).status
        ).toBe(200);

        expect((await fetch(`${bridge.origin}/assets/missing.js`, { headers: { Cookie: cookie } })).status).toBe(404);
        expect(
            (await fetch(`${bridge.origin}/%2e%2e/%2e%2e/package.json`, { headers: { Cookie: cookie } })).status
        ).toBe(404);

        const invoke = async (body: unknown, headers: Record<string, string> = {}) => {
            const response = await fetch(`${bridge.origin}/__agent/invoke`, {
                method: 'POST',
                headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify(body)
            });
            const text = await response.text();
            let json: unknown = text;
            try {
                json = JSON.parse(text);
            } catch {
                // Keep the plain-text refusal for status-only assertions.
            }
            return { status: response.status, json };
        };
        expect(await invoke({ method: 'echo', args: [1, 'two'] })).toEqual({
            status: 200,
            json: { ok: true, result: { args: [1, 'two'] } }
        });
        expect(await invoke({ method: 'nothing', args: [] })).toEqual({ status: 200, json: { ok: true } });
        expect(await invoke({ method: 'fail', args: [] })).toEqual({
            status: 200,
            json: { ok: false, error: 'backend failed' }
        });
        expect((await invoke({ method: 'echo', args: [] }, { Origin: 'http://evil.example' })).status).toBe(403);
        expect((await invoke({ method: 'echo', args: [] }, { Origin: bridge.origin })).status).toBe(200);
        expect((await invoke({ method: 'echo', args: [], extra: true }, {})).status).toBe(200);

        // WebSockets need the cookie and this bridge's own origin.
        await expectSocketRejected(bridge, { Origin: 'http://evil.example' });
        await expectSocketRejected(bridge, { Origin: 'not-an-origin' });
        const socket = await openBridgeSocket(bridge);
        cleanups.push(() => socket.close());
        const messages: any[] = [];
        socket.on('message', (data) => messages.push(JSON.parse(String(data))));
        expect(await waitFor(() => messages.find((message) => message.type === 'ready'))).toBeTruthy();
        backend.emitEvent('sync', { type: 'message', data: 'hello' });
        expect(await waitFor(() => messages.find((message) => message.name === 'sync'))).toEqual({
            type: 'event',
            name: 'sync',
            data: { type: 'message', data: 'hello' }
        });
    });

    it('installs the preload globals and invokes the agent over same-origin fetch', async () => {
        expect(() => new vm.Script(BRIDGE_PRELOAD_SCRIPT)).not.toThrow();
        const calls: any[] = [];
        const window: any = {
            addEventListener() {},
            matchMedia: () => ({ matches: false, addEventListener() {} })
        };
        const fetchMock = async (url: string, init: any) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });
            return {
                ok: true,
                json: async () => ({ ok: true, result: { echo: body.method } })
            };
        };
        class FakeWebSocket {
            readyState = 1;
            addEventListener() {}
            close() {}
        }
        vm.runInNewContext(BRIDGE_PRELOAD_SCRIPT, {
            window,
            navigator: { userAgent: 'test' },
            location: { protocol: 'http:', host: '127.0.0.1:1234', assign() {} },
            fetch: fetchMock,
            WebSocket: FakeWebSocket,
            console,
            setTimeout,
            clearTimeout,
            Map,
            Set,
            JSON
        });
        expect(window.LINUX).toBe(true);
        expect(window.WINDOWS).toBe(false);
        expect(window.vrcxDesktopAgent.mode).toBe('headless');
        expect(window.vrcxDesktopAgent.hostedDeviceChannel).toBe(true);
        expect(await window.interopApi.callDotNetMethod('AppApi', 'GetVersion', [])).toEqual({
            echo: 'interop.callDotNetMethod'
        });
        expect(calls[0]).toEqual({
            url: '/__agent/invoke',
            body: { method: 'interop.callDotNetMethod', args: ['AppApi', 'GetVersion', []] }
        });
        expect(
            await window.vrcxDesktopAgent.rpc('{"target":"x"}', { 'X-Vrcx-Request': 'r1' }, { timeoutMs: 10 })
        ).toEqual({
            echo: 'agent.rpc'
        });
        const unsubscribe = window.electron.onBrowserFocus(() => {});
        expect(typeof unsubscribe).toBe('function');
    });
});

describe('the loopback bridge backend', () => {
    it('serves native interop, RPC, sync, health/update and setup login without giving the page the server token', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-bridge-backend-'));
        const dataPath = path.join(root, 'VRCX');
        fs.mkdirSync(dataPath, { recursive: true });
        const dirs = tempDirs();
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        cleanups.push(() => fs.rmSync(dirs.root, { recursive: true, force: true }));

        const received: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
        let syncAuthorized = '';
        const fake = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                received.push({ path: req.url ?? '', headers: req.headers, body });
                const json = (status: number, value: unknown) => {
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(value));
                };
                if (req.url === '/api/session/refresh') {
                    json(200, { ok: true, token: 'token-2' });
                    return;
                }
                if (req.url === '/api/login') {
                    json(body.includes('123456') ? 200 : 401, { ok: true, token: 'token-new' });
                    return;
                }
                if (req.url === '/api/update-info') {
                    json(200, { serverVersion: '20261114.10.2', release: null });
                    return;
                }
                if (req.url === '/api/rpc') {
                    json(200, { ok: true, target: 'config', body });
                    return;
                }
                if (req.url === '/api/health') {
                    json(200, { ok: true, result: { seat: { holder: null, waiting: [] } } });
                    return;
                }
                if (req.url === '/api/update-check') {
                    json(200, { ok: true, result: { current: 'x', latest: null } });
                    return;
                }
                json(404, { ok: false });
            });
        });
        const wss = new WebSocketServer({ noServer: true });
        fake.on('upgrade', (req, socket, head) => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (url.pathname !== '/api/sync') {
                socket.destroy();
                return;
            }
            syncAuthorized = String(req.headers.authorization ?? '');
            wss.handleUpgrade(req, socket, head, (ws) => {
                ws.send(JSON.stringify({ t: 'hello', resumed: false, seq: 0 }));
                ws.on('message', (data) => ws.send(String(data)));
            });
        });
        await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
        const fakePort = (fake.address() as any).port;
        const fakeOrigin = `http://127.0.0.1:${fakePort}`;
        cleanups.push(async () => {
            await new Promise<void>((resolve) => wss.close(() => resolve()));
            await new Promise<void>((resolve) => {
                fake.close(() => resolve());
                fake.closeAllConnections?.();
            });
        });

        const storage = storageOf({
            VRCX_Servers: JSON.stringify([
                { url: fakeOrigin, token: 'token-1', label: 'Fake', isDefault: true },
                { url: 'https://other.example', token: 'other-token', label: 'Other', isDefault: false }
            ])
        });
        const session = new AgentServerSession({ storage, appVersion: '20261114.10.2' });
        expect(await session.connectDefaultServer()).toMatchObject({ ok: true, server: { token: 'token-2' } });
        cleanups.push(() => session.stop());

        const nativeCalls: any[] = [];
        const native: any = {
            interopApi: {
                callMethod: (className: string, methodName: string, args: unknown[]) => {
                    nativeCalls.push({ className, methodName, args });
                    if (className === 'AppApi' && methodName === 'IsGameRunning') {
                        return true;
                    }
                    return undefined;
                }
            }
        };
        const reader = {
            Get: async () => [['output_log.txt', '2026-01-01T00:00:00Z', 'location', 'wrld']],
            GetLogLines: async () => ['line-1'],
            SetDateTill: async () => undefined,
            Reset: async () => undefined,
            GetNotificationLog: async () => []
        };
        const connected = vi.fn();
        const backend = createBridgeBackend({
            session,
            native,
            storage,
            dataPath,
            caPath: path.join(dataPath, 'custom-ca.pem'),
            getReader: () => reader,
            onSessionConnected: connected,
            platform: () => 'linux'
        });
        const bridge = await startAgentBridge({
            backend,
            staticRoot: dirs.staticRoot,
            setupRoot: dirs.setupRoot,
            vrcxRoot: dirs.vrcxRoot,
            port: 0,
            token: 'bridge-token'
        });
        cleanups.push(() => bridge.close());
        const login = await fetch(`${bridge.origin}/?token=bridge-token`, { redirect: 'manual' });
        const cookie = cookieFrom(login);
        expect(cookie).toBe('vrcx_agent=bridge-token');
        const invoke = async (method: string, args: unknown[] = []) => {
            const response = await fetch(`${bridge.origin}/__agent/invoke`, {
                method: 'POST',
                headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: bridge.origin },
                body: JSON.stringify({ method, args })
            });
            const reply = await response.json();
            if (!reply.ok) {
                throw new Error(reply.error);
            }
            return reply.result;
        };

        expect(await invoke('interop.callDotNetMethod', ['AppApi', 'IsGameRunning', []])).toBe(true);
        expect(nativeCalls[0]).toEqual({ className: 'AppApi', methodName: 'IsGameRunning', args: [] });
        expect(await invoke('agent.logWatcherGetLogLines')).toEqual(['line-1']);
        expect(await invoke('agent.logWatcherGet')).toEqual([
            ['output_log.txt', '2026-01-01T00:00:00Z', 'location', 'wrld']
        ]);

        const rpc = await invoke('agent.rpc', [
            '{"target":"config","method":"getString","args":["lastUserLoggedIn",""]}',
            { 'X-Vrcx-Client': 'test-client', 'X-Vrcx-Request': 'req-1', Cookie: 'nope' },
            { timeoutMs: 5000 }
        ]);
        expect(rpc.httpStatus).toBe(200);
        expect(JSON.parse(rpc.body)).toMatchObject({ ok: true, target: 'config' });
        const rpcRequest = received.find((request) => request.path === '/api/rpc');
        if (!rpcRequest) {
            throw new Error('The RPC request did not reach the server');
        }
        expect(rpcRequest.headers.authorization).toBe('Bearer token-2');
        expect(rpcRequest.headers.cookie).toBeUndefined();
        expect(rpcRequest.headers['x-vrcx-client']).toBe('test-client');
        expect(rpcRequest.headers['x-vrcx-request']).toBe('req-1');

        expect(await invoke('agent.getServerUpdateInfo')).toEqual({
            ok: true,
            result: { serverVersion: '20261114.10.2', release: null }
        });
        expect(await invoke('agent.getServerHealth')).toEqual({ seat: { holder: null, waiting: [] } });
        expect(await invoke('agent.checkForUpdate')).toMatchObject({ ok: true });
        const status = await invoke('agent.getServerStatus');
        expect(status).toEqual({ url: fakeOrigin, label: 'Fake', reachable: true });
        expect(JSON.stringify(status)).not.toContain('token-2');
        expect(await invoke('agent.listServers')).toEqual([
            { url: fakeOrigin, label: 'Fake', isDefault: true, active: true, signedIn: true },
            { url: 'https://other.example', label: 'Other', isDefault: false, active: false, signedIn: true }
        ]);

        expect(await invoke('electron.getArch')).toBe(process.arch);
        expect(await invoke('electron.getClipboardText')).toBe('');
        expect(await invoke('electron.getTempAutoAccept')).toEqual({ enabled: false, userIds: [] });
        expect(await invoke('electron.setTempAutoAccept', [{ enabled: true, userIds: ['usr_a'] }])).toEqual({
            enabled: true,
            userIds: ['usr_a']
        });
        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: false });
        fs.writeFileSync(path.join(dataPath, 'custom-ca.pem'), 'pem');
        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: true });
        expect(await invoke('agent.removeCaCert')).toEqual({ ok: true });
        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: false });

        // Sync relay: the page's WebSocket receives the server's frames through the agent.
        const socket = await openBridgeSocket(bridge);
        cleanups.push(() => socket.close());
        const events: any[] = [];
        socket.on('message', (data) => events.push(JSON.parse(String(data))));
        await waitFor(() => events.find((event) => event.type === 'ready'));
        await invoke('agent.syncConnect', ['protocol=1&client=c1']);
        const openEvent = await waitFor(() =>
            events.find((event) => event.name === 'sync' && event.data.type === 'open')
        );
        expect(openEvent.data.query).toBe('protocol=1&client=c1');
        expect(syncAuthorized).toBe('Bearer token-2');
        const messageEvent = await waitFor(() =>
            events.find((event) => event.name === 'sync' && event.data.type === 'message')
        );
        expect(JSON.parse(messageEvent.data.data)).toMatchObject({ t: 'hello' });
        await invoke('agent.syncAck', [10]);
        await invoke('agent.syncClose');

        // Setup login: a server without a stored session can be paired from the setup page.
        storage.values.set('VRCX_Servers', JSON.stringify([]));
        session.servers = [];
        expect(await invoke('agent.listServers')).toEqual([]);
        const loginResult = await invoke('agent.connectToServer', [fakeOrigin, '123456']);
        expect(loginResult).toEqual({ ok: true });
        expect(JSON.parse(storage.values.get('VRCX_Servers'))).toEqual([
            { url: fakeOrigin, token: 'token-new', label: new URL(fakeOrigin).host, isDefault: true }
        ]);
        expect(connected).toHaveBeenCalledWith(fakeOrigin);
    });
});
