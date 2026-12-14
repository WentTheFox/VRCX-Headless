/**
 * The scripted device against a stand-in for the device routes, which keeps
 * the numbering rules of the device channel: per stream, `lastN` moves only
 * forward, an overlap is skipped, and a gap or an unknown stream is answered
 * with `restart`. The real routes are tested by the device scenarios.
 */
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { generateTotpSecret } from '../../src/totp.ts';
import type { DeviceBatch, DeviceEvent, DeviceHello } from './device-types.ts';
import { createScriptedDevice, DeviceRequestError, fixtureLines, readLogDump } from './scripted-device.ts';

type Stream = { lastN: number; events: DeviceEvent[] };

const TOKEN = 'bearer-token';
const CURSOR = '2026-02-14T19:58:20.000Z';

let server: http.Server;
let origin: string;
const totpSecret = generateTotpSecret();
let streams: Map<string, Stream>;
let seen: { path: string; authorization?: string; body: any }[];
let refuseAll = false;
let stuckAcks = false;
let notReady = 0;
let notReadyRetryAfter = true;

function reply(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

function handle(path: string, body: any, res: http.ServerResponse) {
    if (path === '/api/device/hello') {
        const hello = body as DeviceHello;
        const stream = streams.get(hello.stream) ?? { lastN: 0, events: [] };
        streams.set(hello.stream, stream);
        reply(res, 200, { seat: true, cursor: CURSOR, lastN: stream.lastN, nextN: stream.lastN + 1 });
        return;
    }
    if (path === '/api/device/events') {
        const batch = body as DeviceBatch;
        const stream = streams.get(batch.stream);
        if (!stream || batch.first > stream.lastN + 1) {
            reply(res, 200, { restart: true });
            return;
        }
        if (stuckAcks) {
            reply(res, 200, { acked: stream.lastN });
            return;
        }
        if (batch.events.some((event, i) => event.n !== batch.first + i)) {
            reply(res, 400, { ok: false, error: 'numbers do not follow one another' });
            return;
        }
        batch.events.forEach((event) => {
            if (event.n > stream.lastN) {
                stream.events.push(event);
                stream.lastN = event.n;
            }
        });
        reply(res, 200, { acked: stream.lastN });
        return;
    }
    if (path === '/api/device/release-seat') {
        reply(res, 200, { released: true });
        return;
    }
    if (path === '/api/device/forget') {
        reply(res, 200, { forgotten: false });
        return;
    }
    reply(res, 404, { ok: false, error: 'Not found' });
}

beforeAll(async () => {
    server = http.createServer((req, res) => {
        let text = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => (text += chunk));
        req.on('end', () => {
            const body = text ? JSON.parse(text) : undefined;
            seen.push({ path: req.url, authorization: req.headers.authorization, body });
            if (req.url === '/api/login') {
                reply(res, 200, { ok: true, token: TOKEN });
                return;
            }
            if (notReady > 0) {
                notReady--;
                res.writeHead(503, {
                    'Content-Type': 'application/json',
                    ...(notReadyRetryAfter ? { 'Retry-After': '1' } : {})
                });
                res.end(JSON.stringify({ ok: false, error: 'Starting' }));
                return;
            }
            if (refuseAll || req.headers.authorization !== `Bearer ${TOKEN}`) {
                reply(res, 404, { ok: false, error: 'Not found' });
                return;
            }
            handle(req.url, body, res);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
    streams = new Map();
    seen = [];
    refuseAll = false;
    stuckAcks = false;
    notReady = 0;
    notReadyRetryAfter = true;
});

const line = (second: number): string[] => [
    'output_log_2026-02-14_19-58-02.txt',
    `2026-02-14T19:58:${String(second).padStart(2, '0')}`,
    'event',
    `line ${second}`
];

describe('scripted device', () => {
    it('signs in with a TOTP code and sends the session as a bearer token', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello();
        expect(seen[0].path).toBe('/api/login');
        expect(seen[0].body.code).toMatch(/^\d{6}$/);
        expect(seen[1]).toMatchObject({ path: '/api/device/hello', authorization: `Bearer ${TOKEN}` });
        expect(seen[1].body).toMatchObject({ deviceId: device.deviceId, stream: device.streamId, platform: 'windows' });
    });

    it('replays the lines after the cursor at start, then the initial state', async () => {
        const device = createScriptedDevice({
            server: { origin, totpSecret },
            lines: [line(10), line(19), line(20), line(30)],
            state: { gameRunning: true, steamVRRunning: false }
        });
        await device.start();
        // Started a second before the cursor (19:58:20), so the line at :19 is at the limit and skipped.
        expect(device.outbox.map((event) => event.kind)).toEqual(['log', 'log', 'state']);
        expect(device.outbox.map((event) => event.n)).toEqual([1, 2, 3]);
        expect(device.outbox[0]).toMatchObject({ replay: true, item: line(20) });
        expect(device.outbox[2]).toMatchObject({ initial: true, gameRunning: true });

        const replies = await device.flush();
        expect(replies).toEqual([{ acked: 3 }]);
        expect(device.outbox).toEqual([]);
        expect(streams.get(device.streamId).events).toHaveLength(3);
    });

    it('splits the outbox into batches and carries the game state on each', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret }, batchSize: 2 });
        await device.hello({ initial: false });
        device.queueLines([line(1), line(2), line(3)]);
        device.queueState({ gameRunning: true });
        expect(await device.flush()).toEqual([{ acked: 2 }, { acked: 4 }]);
        const batches = seen.filter((entry) => entry.path === '/api/device/events').map((entry) => entry.body);
        expect(batches.map((batch) => batch.first)).toEqual([1, 3]);
        expect(batches[1]).toMatchObject({ gameRunning: true, steamVRRunning: false });
    });

    it('sends a batch again after a lost reply, which the server reads as an overlap', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello({ initial: false });
        device.queueLines([line(1), line(2)]);
        expect(await device.sendBatch({ dropReply: true })).toBeNull();
        expect(device.outbox).toHaveLength(2);

        await expect.poll(() => streams.get(device.streamId).lastN).toBe(2);
        expect(await device.resend()).toEqual({ acked: 2 });
        expect(device.outbox).toEqual([]);
        expect(streams.get(device.streamId).events).toHaveLength(2);
    });

    it('keeps its stream and outbox across a restart, and numbers on from them', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello({ initial: false });
        device.queueLines([line(1), line(2)]);
        await device.sendBatch();
        device.queueLines([line(3)]);

        const restarted = device.restart();
        expect(restarted.streamId).toBe(device.streamId);
        expect(restarted.deviceId).toBe(device.deviceId);
        expect(restarted.outbox.map((event) => event.n)).toEqual([3]);
        await restarted.hello();
        expect(restarted.outbox.map((event) => event.n)).toEqual([3, 4]);
        expect(await restarted.flush()).toEqual([{ acked: 4 }]);
        // The restart reused the session: only one login.
        expect(seen.filter((entry) => entry.path === '/api/login')).toHaveLength(1);
    });

    it('replays nothing it already forwarded when it starts again after a restart', async () => {
        const lines = [line(20), line(30), line(40)];
        const device = createScriptedDevice({ server: { origin, totpSecret }, lines, batchSize: 2 });
        await device.start();
        expect(await device.sendBatch()).toEqual({ acked: 2 });

        // VRChat wrote one more line while the desktop was closed.
        const restarted = device.restart({ lines: [...lines, line(50)] });
        await restarted.start();
        const logs = restarted.outbox.filter((event) => event.kind === 'log');
        expect(logs.map((event) => event.item[1])).toEqual(['2026-02-14T19:58:40', '2026-02-14T19:58:50']);
        expect(restarted.outbox.map((event) => event.n)).toEqual([3, 4, 5, 6]);
        expect(await restarted.flush()).toEqual([{ acked: 4 }, { acked: 6 }]);
        const sent = streams.get(device.streamId).events.filter((event) => event.kind === 'log');
        expect(sent.map((event) => event.item[1])).toEqual([20, 30, 40, 50].map((second) => line(second)[1]));
    });

    it('starts a new stream after a restart reply, in the order the reader builds it', async () => {
        const lines = [line(20), line(30), line(40)];
        const device = createScriptedDevice({ server: { origin, totpSecret }, lines });
        await device.hello({ initial: false });
        device.queueLines([line(5)]);
        device.queueCrashRelaunch(line(10));
        // Inside the span the replay will cover, and after it.
        device.queueState({ gameRunning: true, at: '2026-02-14T19:58:25.000Z' });
        device.queueState({ gameRunning: false, at: '2026-02-14T19:58:50.000Z' });
        // A batch that leaves a gap after what the server has.
        expect(await device.sendBatch({ first: 5 })).toEqual({ restart: true });

        const oldStream = device.streamId;
        const carried = device.newStream();
        expect(device.streamId).not.toBe(oldStream);
        expect(device.outbox).toEqual([]);
        expect(carried.map((event) => event.kind)).toEqual(['log', 'state', 'state']);

        await device.start({ carried });
        const label = (event: DeviceEvent) => {
            if (event.kind === 'state') {
                return event.initial ? 'initial state' : `state at ${event.at.slice(17, 19)}`;
            }
            return `${event.kind === 'log' && event.replay ? 'replayed' : 'live'} line at ${event.item[1].slice(17)}`;
        };
        // The replayed lines, then the carried events (less the state inside the replay), then the initial state.
        expect(device.outbox.map(label)).toEqual([
            'replayed line at 20',
            'replayed line at 30',
            'replayed line at 40',
            'live line at 10',
            'state at 50',
            'initial state'
        ]);
        expect(device.outbox.map((event) => event.n)).toEqual([1, 2, 3, 4, 5, 6]);
        // The crash-relaunch line goes as a live line, not a replayed one.
        expect(device.outbox[3]).toMatchObject({ kind: 'log', replay: false, item: line(10) });
        expect(device.outbox[3]).not.toHaveProperty('crashRelaunch');
        expect(await device.flush()).toEqual([{ acked: 6 }]);
    });

    it('carries a crash-relaunch line into a later stream across a restart of the client', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello({ initial: false });
        device.queueCrashRelaunch(line(10));
        const restarted = device.restart();
        expect(restarted.newStream()).toEqual([{ kind: 'log', replay: false, item: line(10), crashRelaunch: true }]);
    });

    it('fails fast when an acknowledgement does not move on', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello({ initial: false });
        device.queueLines([line(1)]);
        stuckAcks = true;
        await expect(device.flush()).rejects.toThrow(/does not move on from 0/);
        expect(seen.filter((entry) => entry.path === '/api/device/events')).toHaveLength(1);
    });

    it('sends an empty batch as the keep-alive, and the seat actions', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello({ initial: false });
        expect(await device.keepAlive()).toEqual({ acked: 0 });
        expect(seen.at(-1).body).toMatchObject({ first: 1, events: [] });
        expect(await device.releaseSeat()).toEqual({ released: true });
        expect(await device.forget()).toEqual({ forgotten: false });
    });

    it('tries a request again while the server answers that it is still starting', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello();
        notReady = 2;
        await expect(device.hello()).resolves.toMatchObject({ seat: true });
        expect(seen.filter((entry) => entry.path === '/api/device/hello')).toHaveLength(4);
    });

    it('does not retry a 503 without Retry-After', async () => {
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        await device.hello();
        notReady = 1;
        notReadyRetryAfter = false;
        await expect(device.hello()).rejects.toThrow(DeviceRequestError);
    });

    it('fails every call while the server has no device routes', async () => {
        refuseAll = true;
        const device = createScriptedDevice({ server: { origin, totpSecret } });
        const error = await device.hello().catch((err) => err);
        expect(error).toBeInstanceOf(DeviceRequestError);
        expect(error.status).toBe(404);
        await expect(device.sendBatch()).rejects.toBeInstanceOf(DeviceRequestError);
        expect(device.requests.map((request) => request.status)).toEqual([404, 404]);
    });

    it('reads its input from a fixture and from LogDump output', async () => {
        const lines = fixtureLines('output_log_2026-02-14_19-58-02');
        expect(lines.length).toBeGreaterThan(0);
        expect(lines[0][0]).toBe('output_log_2026-02-14_19-58-02.txt');

        const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-logdump-'));
        try {
            const file = path.join(dir, 'dump.jsonl');
            writeFileSync(file, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`);
            expect(readLogDump(file)).toEqual(lines);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('the types the reader forwards', () => {
        // The device-only types, from the reader's rules; `vrc-quit` among them is still forwarded.
        const DEVICE_ONLY = new Set([
            'screenshot',
            'api-request',
            'sticker-spawn',
            'udon-exception',
            'video-sync',
            'avatar-change',
            'photon-id'
        ]);

        it('numbers a fixture as the reader would: device-only lines take no number, vrc-quit does', () => {
            const lines = fixtureLines('output_log_2026-02-14_19-58-02');
            const forwarded = lines.filter((item) => !DEVICE_ONLY.has(item[2]));
            // The fixture has lines of both kinds, or this test proves nothing.
            expect(forwarded.length).toBeLessThan(lines.length);
            expect(lines.some((item) => item[2] === 'avatar-change')).toBe(true);

            const device = createScriptedDevice({ server: { origin, totpSecret } });
            const events = device.queueLines(lines, { replay: true });
            expect(events.map((event) => (event.kind === 'log' ? event.item : null))).toEqual(forwarded);
            expect(events.map((event) => event.n)).toEqual(forwarded.map((_, i) => i + 1));
        });

        it('forwards vrc-quit and drops the other device-only types', () => {
            const device = createScriptedDevice({ server: { origin, totpSecret } });
            const typed = (type: string, second: number) => [...line(second).slice(0, 2), type];
            const events = device.queueLines([
                typed('screenshot', 1),
                typed('vrc-quit', 2),
                typed('avatar-change', 3),
                typed('location', 4)
            ]);
            expect(events.map((event) => event.kind === 'log' && event.item[2])).toEqual(['vrc-quit', 'location']);
            expect(events.map((event) => event.n)).toEqual([1, 2]);
        });

        it('drops device-only lines from a replay at start', async () => {
            const lines = [line(20), [...line(30).slice(0, 2), 'screenshot', 'x.png'], line(40)];
            const device = createScriptedDevice({ server: { origin, totpSecret }, lines });
            await device.start();
            const logs = device.outbox.filter((event) => event.kind === 'log');
            expect(logs.map((event) => event.item[1])).toEqual([line(20)[1], line(40)[1]]);
        });

        it('queues raw lines exactly as given, for tests of what the server refuses', () => {
            const device = createScriptedDevice({ server: { origin, totpSecret } });
            const events = device.queueRawLines([[...line(1).slice(0, 2), 'avatar-change'], ['not a line']]);
            expect(events.map((event) => event.kind === 'log' && event.item)).toEqual([
                [...line(1).slice(0, 2), 'avatar-change'],
                ['not a line']
            ]);
        });
    });

    it('fails a request whose reply it means to drop when the connection is refused', async () => {
        const closed = await new Promise<number>((resolve) => {
            const probe = net.createServer();
            probe.listen(0, '127.0.0.1', () => {
                const { port } = probe.address() as AddressInfo;
                probe.close(() => resolve(port));
            });
        });
        const device = createScriptedDevice({
            server: { origin: `http://127.0.0.1:${closed}`, totpSecret },
            token: TOKEN
        });
        device.queueLines([line(1)]);
        await expect(device.sendBatch({ dropReply: true })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
        await expect(device.sendBatch()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    }, 10_000);
});
