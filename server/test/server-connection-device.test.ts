/**
 * The desktop main process's device-channel handlers
 * (`src-electron/serverConnection.js`): each route is posted with the
 * bearer token and never a cookie, the device is named by the main process,
 * and the outbox files are kept under VRCX's data folder, for the active
 * server only. Loaded with `electron` and `ws` replaced, as the other
 * main-process tests do.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

const SERVER = 'http://127.0.0.1:9';
const ipcHandle = new Map<string, (...args: any[]) => any>();

function cacheModule(id: string, exports: unknown) {
    const filename = require.resolve(id);
    require.cache[filename] = { id: filename, filename, loaded: true, exports } as any;
}

cacheModule('electron', {
    app: { getVersion: () => '20261114.10.2' },
    ipcMain: { on() {}, handle: (channel, handler) => ipcHandle.set(channel, handler) },
    shell: {}
});
cacheModule('ws', { WebSocket: class extends EventEmitter {} });

type Sent = { url: string; init: RequestInit };
const sent: Sent[] = [];
let reply: () => Promise<Response> = async () => Response.json({});
const realFetch = globalThis.fetch;
const realEnv = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let dataDir: string;
let deviceOutbox: any;

beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-data-'));
    process.env.APPDATA = dataDir;
    process.env.XDG_CONFIG_HOME = dataDir;
    globalThis.fetch = async (url: any, init?: RequestInit) => {
        if (String(url).endsWith('/api/session/refresh')) {
            return Response.json({ ok: true, token: 'token-2' });
        }
        sent.push({ url: String(url), init: init ?? {} });
        return reply();
    };
    const storage = new Map([['VRCX_Servers', JSON.stringify([{ url: SERVER, token: 'token-1', isDefault: true }])]]);
    const { install } = require('../../overlay/src-electron/serverConnection.js');
    deviceOutbox = require('../../overlay/src-electron/deviceOutbox.js');
    const connection = install({
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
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
    for (const [name, value] of Object.entries(realEnv)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
    sent.length = 0;
    reply = async () => Response.json({});
});

const invoke = (channel: string, ...args: unknown[]) => ipcHandle.get(channel)({}, ...args);
const headersOf = (request: Sent) => new Headers(request.init.headers);

describe('the device routes', () => {
    it.each([
        ['vrcx-device-hello', 'hello'],
        ['vrcx-device-events', 'events'],
        ['vrcx-device-release-seat', 'release-seat'],
        ['vrcx-device-forget', 'forget']
    ])('%s posts to /api/device/%s with the bearer token and no cookie', async (channel, route) => {
        reply = async () => Response.json({ released: true }, { headers: { 'Retry-After': '5' } });
        const answer = await invoke(channel, { deviceId: 'dev' });
        expect(sent).toHaveLength(1);
        expect(sent[0].url).toBe(`${SERVER}/api/device/${route}`);
        expect(sent[0].init.method).toBe('POST');
        const headers = headersOf(sent[0]);
        expect(headers.get('authorization')).toBe('Bearer token-2');
        expect(headers.get('cookie')).toBeNull();
        expect(sent[0].init.credentials).toBeUndefined();
        expect(answer).toEqual({ httpStatus: 200, body: { released: true }, retryAfter: 5 });
    });

    it('names the device in the hello, from the main process', async () => {
        await invoke('vrcx-device-hello', { deviceId: 'dev', stream: 's', gameRunning: false, steamVRRunning: false });
        const body = JSON.parse(sent[0].init.body as string);
        expect(body).toMatchObject({ deviceId: 'dev', stream: 's', name: os.hostname().slice(0, 64) });
        expect(['windows', 'linux', 'macos']).toContain(body.platform);
    });

    it('answers a 503 with its Retry-After, a non-JSON reply with no body, and refuses a body that is not an object', async () => {
        reply = async () => new Response('busy', { status: 503 });
        expect(await invoke('vrcx-device-events', {})).toEqual({ httpStatus: 503, body: null, retryAfter: null });
        expect(await invoke('vrcx-device-events', 'text')).toMatchObject({ transportError: 'refused' });
        expect(await invoke('vrcx-device-hello', null)).toMatchObject({ transportError: 'refused' });
        expect(sent).toHaveLength(1);
    });

    it('answers a transport error when no reply came', async () => {
        reply = async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
            });
        };
        expect(await invoke('vrcx-device-events', {})).toMatchObject({ transportError: 'refused' });
    });

    it('reads the server health with the bearer token for the seat line', async () => {
        reply = async () => Response.json({ ok: true, result: { seat: { holder: null, waiting: [] } } });
        expect(await invoke('vrcx-server-health')).toEqual({ seat: { holder: null, waiting: [] } });
        expect(headersOf(sent[0]).get('authorization')).toBe('Bearer token-2');
        reply = async () => Response.json({ ok: false }, { status: 401 });
        expect(await invoke('vrcx-server-health')).toBeNull();
        reply = async () => {
            throw new TypeError('fetch failed');
        };
        expect(await invoke('vrcx-server-health')).toBeNull();
    });
});

describe('the outbox files', () => {
    it('live under VRCX’s data folder, one folder per server, and only the active server’s may be written', async () => {
        const { key, segments } = await invoke('vrcx-outbox-read');
        expect(key).toBe(deviceOutbox.serverKey(SERVER));
        expect(segments).toEqual([]);
        expect(await invoke('vrcx-outbox-append', key, [{ t: 'e', s: 'stream' }], true)).toEqual({
            seq: 1,
            bytes: expect.any(Number)
        });
        expect(readdirSync(path.join(dataDir, 'VRCX', 'device-outbox', key))).toEqual(['00000001.seg']);
        expect(() => invoke('vrcx-outbox-append', deviceOutbox.serverKey('http://other'), [{}], true)).toThrow(
            'Not the active server'
        );
        expect(() => invoke('vrcx-outbox-trim', '../x', [1])).toThrow('Not the active server');
        await invoke('vrcx-outbox-trim', key, [1]);
        expect(readdirSync(path.join(dataDir, 'VRCX', 'device-outbox', key))).toEqual([]);
    });
});
