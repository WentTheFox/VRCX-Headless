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

import { loadIdentity } from '../../client-desktop/device/identity.ts';
import { openOutbox, type DeviceEvent, type OutboxFiles } from '../../client-desktop/device/outbox.ts';
import { createDeviceSender } from '../../client-desktop/device/sender.ts';

const require = createRequire(import.meta.url);

const SERVER = 'http://127.0.0.1:9';
const OTHER_SERVER = 'http://127.0.0.1:10';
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
let reply: (url: string, init: RequestInit) => Promise<Response> = async () => Response.json({});
const realFetch = globalThis.fetch;
const realEnv = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let dataDir: string;
let deviceOutbox: any;
let connection: any;
/** The main process's start after `restartApp()`: the default server's session is refreshed again. */
let restarted: Promise<boolean> = Promise.resolve(true);

beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-data-'));
    process.env.APPDATA = dataDir;
    process.env.XDG_CONFIG_HOME = dataDir;
    globalThis.fetch = async (url: any, init?: RequestInit) => {
        if (String(url).endsWith('/api/session/refresh')) {
            return Response.json({ ok: true, token: 'token-2' });
        }
        sent.push({ url: String(url), init: init ?? {} });
        return reply(String(url), init ?? {});
    };
    const storage = new Map([
        [
            'VRCX_Servers',
            JSON.stringify([
                { url: SERVER, token: 'token-1', isDefault: true },
                { url: OTHER_SERVER, token: 'token-1', isDefault: false }
            ])
        ]
    ]);
    const { install } = require('../../overlay/src-electron/serverConnection.js');
    deviceOutbox = require('../../overlay/src-electron/deviceOutbox.js');
    connection = install({
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
        getVRCXStorage: () => ({ Get: (key) => storage.get(key) ?? '', Set: (k, v) => storage.set(k, v), Save() {} }),
        loadRealApp() {},
        loadServerSetup() {},
        restartApp() {
            restarted = connection.connectDefaultServer();
        },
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
        // Other tests here write to this outbox: it starts empty.
        rmSync(path.join(dataDir, 'VRCX', 'device-outbox'), { recursive: true, force: true });
        const { key, segments } = await invoke('vrcx-outbox-read');
        expect(key).toBe(deviceOutbox.serverKey(SERVER));
        expect(segments).toEqual([]);
        expect(await invoke('vrcx-outbox-append', key, { t: 'e', s: 'stream' }, true)).toEqual({
            seq: 1,
            bytes: expect.any(Number)
        });
        expect(readdirSync(path.join(dataDir, 'VRCX', 'device-outbox', key))).toEqual(['00000001.seg']);
        expect(() => invoke('vrcx-outbox-append', deviceOutbox.serverKey('http://other'), {}, true)).toThrow(
            'Not the active server'
        );
        expect(() => invoke('vrcx-outbox-trim', '../x', [1])).toThrow('Not the active server');
        await invoke('vrcx-outbox-trim', key, [1]);
        expect(readdirSync(path.join(dataDir, 'VRCX', 'device-outbox', key))).toEqual([]);
    });
});

/** The renderer's view of the outbox files: the preload's three calls, answered by the real handlers. */
const ipcFiles: OutboxFiles = {
    read: () => invoke('vrcx-outbox-read'),
    append: (key, record, durable) => invoke('vrcx-outbox-append', key, record, durable),
    trim: (key, seqs) => invoke('vrcx-outbox-trim', key, seqs)
};

async function switchTo(url: string) {
    expect(await invoke('vrcx-switch-server', url)).toEqual({ ok: true });
    expect(await restarted).toBe(true);
}

// S26's desktop half, through the real main-process handlers, outbox and sender: with events of server A waiting,
// switching to server B and back keeps them on disk for A, and B is sent none of them.
describe('switching servers with events waiting', () => {
    it("keeps A's waiting events for A, and gives B none of them", async () => {
        const waiting: DeviceEvent[] = [
            { kind: 'log', n: 1, replay: false, item: ['output_log.txt', '2026-12-10T10:00:01Z', 'location', 'wrld'] },
            {
                kind: 'state',
                n: 2,
                at: '2026-12-10T10:00:02.000Z',
                initial: false,
                gameRunning: true,
                steamVRRunning: false
            }
        ];
        const onA = await openOutbox(ipcFiles);
        expect(onA.key).toBe(deviceOutbox.serverKey(SERVER));
        await onA.useStream('stream-a');
        for (const event of waiting) {
            await onA.append(event);
        }

        await switchTo(OTHER_SERVER);
        const onB = await openOutbox(ipcFiles);
        expect(onB.key).toBe(deviceOutbox.serverKey(OTHER_SERVER));
        expect(onB.stream()).toBeNull();
        expect(onB.peek(10)).toEqual([]);
        // A page left from before the switch cannot write to A's outbox.
        expect(() => invoke('vrcx-outbox-append', onA.key, { t: 'e', s: 'stream-a' }, true)).toThrow(
            'Not the active server'
        );

        // B's sender, through the main process's routes: it reaches B only, and sends nothing of A's.
        sent.length = 0;
        const received: DeviceEvent[] = [];
        reply = async (url, init) => {
            const body = JSON.parse(init.body as string);
            if (url.endsWith('/api/device/hello')) {
                return Response.json({ seat: false, cursor: '2026-12-10T09:00:00.000Z', lastN: 0, nextN: 1 });
            }
            received.push(...body.events);
            return Response.json({ acked: body.events.at(-1)?.n ?? 0 });
        };
        const storage = new Map([['VRCX_DeviceId', '0f8e6c0a-3a4b-4c5d-8e9f-0a1b2c3d4e5f']]);
        const sender = createDeviceSender({
            transport: {
                hello: (body) => invoke('vrcx-device-hello', body),
                events: (body) => invoke('vrcx-device-events', body)
            },
            outbox: onB,
            identity: await loadIdentity(
                { Get: (key) => storage.get(key) ?? '', Set: (key, value) => void storage.set(key, value) },
                onB.key
            ),
            gameState: () => ({ gameRunning: false, steamVRRunning: false }),
            replay: async () => ({ newestAt: null })
        });
        sender.start();
        await expect.poll(() => received.length).toBe(1);
        await sender.stop();
        expect(received.map((event) => event.kind === 'state' && event.initial)).toEqual([true]);
        expect(new Set(sent.map((request) => new URL(request.url).origin))).toEqual(new Set([OTHER_SERVER]));

        await switchTo(SERVER);
        const backOnA = await openOutbox(ipcFiles);
        expect(backOnA.key).toBe(onA.key);
        expect(backOnA.stream()).toBe('stream-a');
        expect(backOnA.peek(10)).toEqual(waiting);
        // And B's outbox is still B's own: its stream, and nothing of A's.
        const streamOfB = onB.stream();
        await switchTo(OTHER_SERVER);
        const backOnB = await openOutbox(ipcFiles);
        expect(backOnB.stream()).toBe(streamOfB);
        expect(backOnB.peek(10).filter((event) => event.kind !== 'state' || !event.initial)).toEqual([]);
        await switchTo(SERVER);
    });
});
