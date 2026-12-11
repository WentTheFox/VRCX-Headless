/**
 * The desktop main process's sync relay (`src-electron/serverConnection.js`):
 * it opens `/api/sync` for the renderer, stops reading while the renderer
 * is behind, and does not connect a desktop newer than its server; and the
 * RPC relay, which answers such a desktop without a request. Loaded
 * with `electron` and `ws` replaced, as the other main-process tests do.
 */
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);

const SERVER = 'http://127.0.0.1:9';
const APP_VERSION = '20261114.10.2';

const ipcOn = new Map<string, (...args: any[]) => unknown>();
const ipcHandle = new Map<string, (...args: any[]) => unknown>();
const sent: { channel: string; payload: any }[] = [];

class FakeWs extends EventEmitter {
    static created: FakeWs[] = [];
    isPaused = false;
    closed = false;
    readonly url: string;
    readonly options: any;

    constructor(url: string, options: any) {
        super();
        this.url = url;
        this.options = options;
        FakeWs.created.push(this);
    }

    pause() {
        this.isPaused = true;
    }

    resume() {
        this.isPaused = false;
    }

    close() {
        this.closed = true;
    }
}

function cacheModule(id: string, exports: unknown) {
    const filename = require.resolve(id);
    require.cache[filename] = { id: filename, filename, loaded: true, exports } as any;
}

cacheModule('electron', {
    app: { getVersion: () => APP_VERSION },
    ipcMain: {
        on: (channel, handler) => ipcOn.set(channel, handler),
        handle: (channel, handler) => ipcHandle.set(channel, handler)
    },
    shell: {}
});
cacheModule('ws', { WebSocket: FakeWs });

const updateInfo = vi.fn<() => Promise<Response>>();
const rpcFetch = vi.fn<(init?: RequestInit) => Promise<Response>>();
const realFetch = globalThis.fetch;

let connection: any;
const storedServers = (url: string) => JSON.stringify([{ url, token: 'token-1', isDefault: true }]);
const storage = new Map([['VRCX_Servers', storedServers(SERVER)]]);

beforeAll(async () => {
    globalThis.fetch = async (url: any, init?: RequestInit) => {
        if (url.endsWith('/api/session/refresh')) {
            return Response.json({ ok: true, token: 'token-2' });
        }
        if (url.endsWith('/api/update-info')) {
            return updateInfo();
        }
        if (url.endsWith('/api/rpc')) {
            return rpcFetch(init);
        }
        throw new Error(`unexpected fetch ${url}`);
    };
    const { install } = require('../../overlay/src-electron/serverConnection.js');
    connection = install({
        getMainWindow: () => ({
            isDestroyed: () => false,
            webContents: { send: (channel, payload) => sent.push({ channel, payload }) }
        }),
        getVRCXStorage: () => ({ Get: (key) => storage.get(key) ?? '', Set: (k, v) => storage.set(k, v), Save() {} }),
        loadRealApp() {},
        loadServerSetup() {},
        restartApp() {},
        callDotNetMethodChecked() {}
    });
    if (!(await connection.connectDefaultServer())) {
        throw new Error('The stored server session did not refresh');
    }
});

afterAll(() => {
    globalThis.fetch = realFetch;
});

beforeEach(() => {
    sent.length = 0;
    updateInfo.mockReset();
    rpcFetch.mockReset();
});

const syncSockets = () => FakeWs.created.filter((ws) => ws.url.includes('/api/sync'));

async function connect(query = 'protocol=1&client=client-aaaa') {
    const before = syncSockets().length;
    ipcOn.get('vrcx-sync-connect')({}, query);
    await vi.waitFor(() => {
        expect(syncSockets().length > before || sent.some((s) => s.payload?.type === 'versionMismatch')).toBe(true);
    });
    return syncSockets().length > before ? syncSockets().at(-1) : null;
}

describe('the sync relay', () => {
    it('opens /api/sync with the query and the bearer token, and relays its events as strings', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        const ws = await connect();
        expect(ws.url).toBe('ws://127.0.0.1:9/api/sync?protocol=1&client=client-aaaa');
        expect(ws.options.headers.Authorization).toBe('Bearer token-2');
        ws.emit('open');
        ws.emit('message', Buffer.from('{"t":"hb","seq":0}'), false);
        ws.emit('close', 4003, Buffer.from('Server shutting down'));
        expect(sent.map((s) => s.payload)).toEqual([
            { type: 'open', query: 'protocol=1&client=client-aaaa' },
            { type: 'message', data: '{"t":"hb","seq":0}' },
            { type: 'close', query: 'protocol=1&client=client-aaaa', code: 4003, reason: 'Server shutting down' }
        ]);
        expect(sent.every((s) => s.channel === 'vrcx-sync-event')).toBe(true);
    });

    it('stops reading past 8 MiB unacknowledged and reads again below 4 MiB', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        const ws = await connect();
        const chunk = 'x'.repeat(1024 * 1024);
        for (let i = 0; i < 8; i++) {
            ws.emit('message', Buffer.from(chunk), false);
        }
        expect(ws.isPaused).toBe(false);
        ws.emit('message', Buffer.from(chunk), false);
        expect(ws.isPaused).toBe(true);
        const ack = ipcOn.get('vrcx-sync-ack');
        ack({}, 4 * 1024 * 1024);
        expect(ws.isPaused).toBe(true);
        ack({}, 1024 * 1024 + 1);
        expect(ws.isPaused).toBe(false);
    });

    it('starts the count again on a new connection, as after a renderer reload', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        const first = await connect();
        for (let i = 0; i < 8; i++) {
            first.emit('message', Buffer.from('x'.repeat(1024 * 1024)), false);
        }
        const second = await connect();
        expect(first.closed).toBe(true);
        second.emit('message', Buffer.from('x'.repeat(1024 * 1024)), false);
        expect(second.isPaused).toBe(false);
    });

    it("does not connect when the server's MAJOR.MINOR is older, and says so", async () => {
        connection.setServerVersion('http://elsewhere', '0.0.0');
        updateInfo.mockResolvedValue(Response.json({ serverVersion: '20261114.9.4', release: null }));
        expect(await connect()).toBeNull();
        expect(sent.map((s) => s.payload)).toContainEqual({
            type: 'versionMismatch',
            query: 'protocol=1&client=client-aaaa',
            client: 'newer',
            serverVersion: '20261114.9.4'
        });
    });

    it('answers RPC with versionMismatch, without a request, while the server is older', async () => {
        connection.setServerVersion(SERVER, '20261114.9.4');
        const reply = await ipcHandle.get('vrcx-rpc')({}, '{}', {}, { timeoutMs: 1000 });
        expect(reply).toEqual({ ok: false, error: 'versionMismatch' });
        expect(rpcFetch).not.toHaveBeenCalled();
    });

    it('connects when /api/update-info cannot be reached, and leaves the protocol check to the server', async () => {
        connection.setServerVersion('http://elsewhere', '0.0.0');
        updateInfo.mockRejectedValue(new TypeError('fetch failed'));
        expect(await connect()).not.toBeNull();
    });

    it('connects to a server of the same or a newer MINOR', async () => {
        connection.setServerVersion(SERVER, '20261114.11.0');
        expect(await connect()).not.toBeNull();
    });
});

describe('the RPC relay', () => {
    it('posts the body with the bearer token and the named headers only, and returns the reply text', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        let init: RequestInit;
        rpcFetch.mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
        const spy = vi.spyOn(globalThis, 'fetch');
        const reply = await ipcHandle.get('vrcx-rpc')(
            {},
            '{"target":"db"}',
            { 'X-Vrcx-Client': 'client-aaaa', 'X-Vrcx-Request': 'req-1', Cookie: 'no' },
            { timeoutMs: 1000 }
        );
        init = spy.mock.calls.at(-1)[1];
        spy.mockRestore();
        expect(reply).toEqual({ httpStatus: 200, body: '{"ok":true}' });
        expect(init.body).toBe('{"target":"db"}');
        expect(init.headers).toEqual({
            'Content-Type': 'application/json',
            Authorization: 'Bearer token-2',
            'X-Vrcx-Client': 'client-aaaa',
            'X-Vrcx-Request': 'req-1'
        });
    });

    it('tells a refused connection from a lost reply', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        const failure = (code: string) =>
            Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
        const rpc = ipcHandle.get('vrcx-rpc');
        for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
            rpcFetch.mockRejectedValueOnce(failure(code));
            expect(await rpc({}, '{}', {}, { timeoutMs: 1000 })).toMatchObject({ transportError: 'refused' });
        }
        rpcFetch.mockRejectedValueOnce(failure('ECONNRESET'));
        expect(await rpc({}, '{}', {}, { timeoutMs: 1000 })).toMatchObject({ transportError: 'unknown' });
    });

    it("waits for the version before the first RPC when none is known, sharing the sync gate's request", async () => {
        connection.setServerVersion('http://elsewhere', '0.0.0');
        let answer: (response: Response) => void;
        updateInfo.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
        const rpc = ipcHandle.get('vrcx-rpc')({}, '{}', {}, { timeoutMs: 1000 });
        ipcOn.get('vrcx-sync-connect')({}, 'protocol=1&client=client-aaaa');
        await vi.waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
        expect(rpcFetch).not.toHaveBeenCalled();

        answer(Response.json({ serverVersion: '20261114.9.4', release: null }));
        expect(await rpc).toEqual({ ok: false, error: 'versionMismatch' });
        await vi.waitFor(() => expect(sent.map((s) => s.payload?.type)).toContain('versionMismatch'));
        expect(updateInfo).toHaveBeenCalledTimes(1);
        expect(rpcFetch).not.toHaveBeenCalled();
    });

    // The version was checked for the server the request started with; after a switch it must not go, with the new
    // server's token, to the one whose version was never compared.
    it('sends no RPC when the server changes while its version is checked', async () => {
        connection.setServerVersion('http://elsewhere', '0.0.0');
        let answer: (response: Response) => void = () => {};
        updateInfo.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
        rpcFetch.mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
        const rpc = ipcHandle.get('vrcx-rpc')({}, '{}', {}, { timeoutMs: 1000 });
        await vi.waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
        storage.set('VRCX_Servers', storedServers('https://other.example'));
        try {
            await connection.connectDefaultServer();
            answer(Response.json({ serverVersion: APP_VERSION, release: null }));
            expect(await rpc).toMatchObject({ transportError: 'refused' });
            expect(rpcFetch).not.toHaveBeenCalled();
        } finally {
            storage.set('VRCX_Servers', storedServers(SERVER));
            await connection.connectDefaultServer();
        }
    });

    it('asks once for a version the server does not report, then lets RPCs through for a while', async () => {
        connection.setServerVersion('http://elsewhere', '0.0.0');
        updateInfo.mockResolvedValue(new Response('Not found', { status: 404 }));
        rpcFetch.mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
        const rpc = ipcHandle.get('vrcx-rpc');
        expect(await rpc({}, '{}', {}, { timeoutMs: 1000 })).toEqual({ httpStatus: 200, body: '{"ok":true}' });
        expect(await rpc({}, '{}', {}, { timeoutMs: 1000 })).toEqual({ httpStatus: 200, body: '{"ok":true}' });
        expect(updateInfo).toHaveBeenCalledTimes(1);
        expect(rpcFetch).toHaveBeenCalledTimes(2);
    });

    it('keeps the timeout within 1 s to 2 minutes, uses 60 s for one that is not a finite number, and none for null', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        rpcFetch.mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        const rpc = ipcHandle.get('vrcx-rpc');
        for (const timeoutMs of [Infinity, Number.NaN, 1e12, -5, 0, 30_000, '5000', undefined]) {
            await rpc({}, '{}', {}, { timeoutMs });
        }
        expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
            60_000, 60_000, 120_000, 1_000, 1_000, 30_000, 60_000, 60_000
        ]);
        // Database maintenance asks for no timeout.
        timeout.mockClear();
        await rpc({}, '{}', {}, { timeoutMs: null });
        expect(timeout).not.toHaveBeenCalled();
        expect(rpcFetch.mock.lastCall?.[0]?.signal).toBeUndefined();
        timeout.mockRestore();
    });

    it('refuses malformed input without a request, and leaves the reachable state alone', async () => {
        connection.setServerVersion(SERVER, '20261114.10.0');
        const rpc = ipcHandle.get('vrcx-rpc');
        const status = ipcHandle.get('vrcx-get-server-status') as () => Promise<{ reachable: boolean }>;
        const before = (await status()).reachable;
        for (const [body, headers] of [
            ['{}', { 'X-Vrcx-Request': 'req-1\r\nX-Evil: 1' }],
            ['{}', { 'X-Vrcx-Client': 'client\n' }],
            ['{}', { 'X-Vrcx-Client': 7 }],
            ['{}', 'X-Vrcx-Client: a'],
            [{ target: 'db' }, {}]
        ] as const) {
            expect(await rpc({}, body, headers, { timeoutMs: 1000 })).toMatchObject({ transportError: 'refused' });
        }
        expect(rpcFetch).not.toHaveBeenCalled();
        expect((await status()).reachable).toBe(before);
        expect(sent.some((s) => s.channel === 'vrcx-server-status-changed')).toBe(false);
    });
});

describe("the server's update info without an RPC", () => {
    it('answers what /api/update-info reports', async () => {
        const info = { serverVersion: '20261114.11.0', release: null, repo: 'a/b', repoLocked: false };
        updateInfo.mockResolvedValue(Response.json(info));
        expect(await ipcHandle.get('vrcx-server-update-info')()).toEqual({ ok: true, result: info });
        expect(rpcFetch).not.toHaveBeenCalled();
    });

    it('fails on a reply without a version, or none', async () => {
        updateInfo.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
        expect(await ipcHandle.get('vrcx-server-update-info')()).toEqual({
            ok: false,
            error: 'The server answered 404'
        });
        updateInfo.mockRejectedValueOnce(new TypeError('fetch failed'));
        expect(await ipcHandle.get('vrcx-server-update-info')()).toMatchObject({ ok: false });
    });
});
