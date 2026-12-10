/**
 * The desktop's device sender (`client-desktop/device/sender.ts`) against an
 * in-memory server that follows the device channel's rules: unknown stream
 * or gap answers `restart`, an overlap skips what it has, `wait` while
 * another device holds the seat.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeviceBatchType } from '../../../shared/protocol/device.ts';
import { loadIdentity, type IdentityStorage } from '../../../client-desktop/device/identity.ts';
import { openOutbox, type DeviceEvent, type Outbox, type OutboxFiles } from '../../../client-desktop/device/outbox.ts';
import {
    createDeviceSender,
    type DeviceReply,
    type DeviceSender,
    type HelloBody,
    type SenderOptions
} from '../../../client-desktop/device/sender.ts';
import { deviceTransportFrom, outboxFilesFrom } from '../../../client-desktop/device/bridge.ts';

const DEVICE = '0f8e6c0a-3a4b-4c5d-8e9f-0a1b2c3d4e5f';
const CURSOR = '2026-12-10T09:00:00.000Z';

/** Segment files in memory, as the main process keeps them on disk. */
function memoryFiles(): OutboxFiles & { segments: Map<number, unknown[]> } {
    const segments = new Map<number, unknown[]>();
    let active = 1;
    return {
        segments,
        async read() {
            active = Math.max(0, ...segments.keys()) + 1;
            return {
                key: 'server-0000000000000000',
                segments: [...segments.entries()].map(([seq, records]) => ({
                    seq,
                    bytes: JSON.stringify(records).length,
                    records: structuredClone(records),
                    skipped: 0
                }))
            };
        },
        async append(_key, records) {
            const into = segments.get(active) ?? [];
            into.push(...structuredClone(records));
            segments.set(active, into);
            return { seq: active, bytes: JSON.stringify(into).length };
        },
        async trim(_key, seqs) {
            for (const seq of seqs) {
                segments.delete(seq);
            }
        }
    };
}

function memoryStorage(): IdentityStorage & { values: Map<string, string> } {
    const values = new Map<string, string>();
    return {
        values,
        Get: async (key) => values.get(key) ?? '',
        Set: async (key, value) => void values.set(key, value)
    };
}

type Stream = { lastN: number; received: DeviceEvent[] };

/** The server side of the channel, by its rules, recording every request. */
function fakeServer() {
    const streams = new Map<string, Stream>();
    const requests: { route: 'hello' | 'events'; body: any }[] = [];
    const server = {
        streams,
        requests,
        seat: true,
        /** Batches to answer with `wait: true`. */
        wait: 0,
        /** Requests to fail as if the network were down. */
        fail: 0,
        unavailable: 0,
        /** Hellos to answer with a body that is not a hello reply. */
        malformed: 0,
        restartNext: false,
        /** Indexes of the requests that failed. */
        failedAt: [] as number[],
        onEvents: (_body: DeviceBatchType) => undefined as void,
        stream(id: string) {
            return streams.get(id);
        },
        received(id: string) {
            return streams.get(id)?.received ?? [];
        },
        helloCount: () => requests.filter((request) => request.route === 'hello').length,
        async hello(body: HelloBody): Promise<DeviceReply> {
            requests.push({ route: 'hello', body });
            if (server.fail > 0) {
                server.fail -= 1;
                server.failedAt.push(requests.length - 1);
                return { transportError: 'refused', error: 'down' };
            }
            if (server.malformed > 0) {
                server.malformed -= 1;
                return { httpStatus: 200, body: { seat: 'yes' } };
            }
            if (server.unavailable > 0) {
                server.unavailable -= 1;
                return { httpStatus: 503, body: { ok: false }, retryAfter: null };
            }
            const known = streams.get(body.stream) ?? { lastN: 0, received: [] };
            streams.set(body.stream, known);
            return {
                httpStatus: 200,
                body: { seat: server.seat, cursor: CURSOR, lastN: known.lastN, nextN: known.lastN + 1 }
            };
        },
        async events(body: DeviceBatchType): Promise<DeviceReply> {
            requests.push({ route: 'events', body });
            server.onEvents(body);
            if (server.fail > 0) {
                server.fail -= 1;
                server.failedAt.push(requests.length - 1);
                throw new Error('network down');
            }
            const known = streams.get(body.stream);
            if (server.restartNext || !known || body.first > known.lastN + 1) {
                server.restartNext = false;
                return { httpStatus: 200, body: { restart: true } };
            }
            if (server.wait > 0) {
                server.wait -= 1;
                return { httpStatus: 200, body: { acked: known.lastN, wait: true } };
            }
            for (const event of body.events) {
                if (event.n > known.lastN) {
                    known.received.push(event);
                    known.lastN = event.n;
                }
            }
            return { httpStatus: 200, body: { acked: known.lastN } };
        }
    };
    return server;
}

let senders: DeviceSender[] = [];

afterEach(async () => {
    await Promise.all(senders.map((sender) => sender.stop()));
    senders = [];
});

let game = { gameRunning: false, steamVRRunning: false };

async function setup(
    options: {
        files?: ReturnType<typeof memoryFiles>;
        storage?: ReturnType<typeof memoryStorage>;
        server?: ReturnType<typeof fakeServer>;
        caps?: { maxEvents?: number };
        sender?: Partial<SenderOptions>;
    } = {}
) {
    const files = options.files ?? memoryFiles();
    const storage = options.storage ?? memoryStorage();
    if (!storage.values.has('VRCX_DeviceId')) {
        storage.values.set('VRCX_DeviceId', DEVICE);
    }
    const server = options.server ?? fakeServer();
    const outbox = await openOutbox(files, options.caps);
    const identity = await loadIdentity(storage, outbox.key);
    let streamCount = 0;
    const sender = createDeviceSender({
        transport: { hello: (body) => server.hello(body), events: (body) => server.events(body) },
        outbox,
        identity,
        gameState: () => game,
        newStreamId: () => `stream-${++streamCount}`,
        keepAliveMs: 20,
        waitRetryMs: 20,
        backoffFirstMs: 5,
        backoffMaxMs: 20,
        ...options.sender
    });
    senders.push(sender);
    return { files, storage, server, outbox, identity, sender };
}

const logLine = (second: number, type = 'location') => ({
    kind: 'log' as const,
    replay: false,
    item: ['output_log.txt', `2026-12-10T10:00:${String(second).padStart(2, '0')}.000Z`, type]
});
const stateAt = (at: string, gameRunning: boolean) => ({
    kind: 'state' as const,
    at,
    initial: false,
    gameRunning,
    steamVRRunning: false
});
const numbers = (events: DeviceEvent[]) => events.map((event) => event.n);
const summary = (events: DeviceEvent[]) =>
    events.map((event) =>
        event.kind === 'state' ? `${event.n}:state${event.initial ? ':initial' : ''}` : `${event.n}:${event.item[2]}`
    );

describe('the device sender', () => {
    it('says hello on start, then sends an initial state event and what is appended, in order', async () => {
        game = { gameRunning: true, steamVRRunning: false };
        const { server, sender, outbox, storage } = await setup();
        sender.start();
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(1));
        await sender.append(logLine(1));
        await sender.append(logLine(2, 'player-joined'));
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(3));
        expect(server.requests[0]).toEqual({
            route: 'hello',
            body: { deviceId: DEVICE, stream: 'stream-1', gameRunning: true, steamVRRunning: false }
        });
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial', '2:location', '3:player-joined']);
        await vi.waitFor(() => expect(outbox.peek(10)).toEqual([]));
        expect(JSON.parse(storage.values.get('VRCX_DeviceStreams'))).toEqual({ 'server-0000000000000000': 'stream-1' });
        expect(sender.state()).toMatchObject({
            stream: 'stream-1',
            lastN: 3,
            seat: true,
            cursor: CURSOR,
            waiting: false
        });
    });

    it('numbers new events after the unsent ones the outbox holds, renumbering none', async () => {
        const files = memoryFiles();
        const storage = memoryStorage();
        const server = fakeServer();
        // A run that stored 101 to 300 while the server, which has processed up to 100, was down.
        server.streams.set('stream-a', { lastN: 100, received: [] });
        storage.values.set('VRCX_DeviceStreams', JSON.stringify({ 'server-0000000000000000': 'stream-a' }));
        const before = await openOutbox(files);
        await before.useStream('stream-a');
        for (let n = 101; n <= 300; n++) {
            await before.append({ ...logLine(n % 60), n });
        }

        const { sender } = await setup({ files, storage, server });
        sender.start();
        await vi.waitFor(() => expect(sender.state().lastN).toBe(301));
        await sender.append(logLine(5));
        await vi.waitFor(() => expect(server.stream('stream-a').lastN).toBe(302));
        const received = server.received('stream-a');
        expect(numbers(received)).toEqual(Array.from({ length: 202 }, (_, i) => 101 + i));
        expect(summary(received).slice(-2)).toEqual(['301:state:initial', '302:location']);
        // At most 500 a batch, numbered on from lastN + 1.
        const batches = server.requests.filter((request) => request.route === 'events' && request.body.events.length);
        expect(batches.map((request) => request.body.first)).toContain(101);
        expect(Math.max(...batches.map((request) => request.body.events.length))).toBeLessThanOrEqual(500);
    });

    it('takes the server’s nextN when the outbox was lost but the stream kept', async () => {
        const storage = memoryStorage();
        const server = fakeServer();
        server.streams.set('stream-a', { lastN: 40, received: [] });
        storage.values.set('VRCX_DeviceStreams', JSON.stringify({ 'server-0000000000000000': 'stream-a' }));
        const { sender } = await setup({ storage, server });
        sender.start();
        await vi.waitFor(() => expect(server.stream('stream-a').lastN).toBe(41));
        expect(summary(server.received('stream-a'))).toEqual(['41:state:initial']);
    });

    it('says hello again before retrying a failed request, on reconnect, and after the server was unavailable', async () => {
        const { server, sender } = await setup();
        server.unavailable = 1;
        sender.start();
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(server.helloCount()).toBe(2);

        server.fail = 1;
        await sender.append(logLine(1));
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(3));
        // The failed batch is followed by a hello, and its initial event goes after the batch.
        const failed = server.failedAt.at(-1);
        expect(server.requests[failed].route).toBe('events');
        expect(server.requests[failed + 1].route).toBe('hello');
        expect(server.helloCount()).toBe(3);
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial', '2:location', '3:state:initial']);

        sender.reconnect();
        await vi.waitFor(() => expect(server.helloCount()).toBe(4));
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(4));
    });

    it('sends a keep-alive only while the outbox is empty', async () => {
        const server = fakeServer();
        let outbox: Outbox;
        const nonEmptyKeepAlives: number[] = [];
        server.onEvents = (body) => {
            if (body.events.length === 0 && outbox.peek(1).length > 0) {
                nonEmptyKeepAlives.push(body.first);
            }
        };
        const context = await setup({ server });
        outbox = context.outbox;
        context.sender.start();
        await vi.waitFor(() =>
            expect(
                server.requests.filter((r) => r.route === 'events' && r.body.events.length === 0).length
            ).toBeGreaterThan(1)
        );
        for (let second = 0; second < 5; second++) {
            await context.sender.append(logLine(second));
        }
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(6));
        const keepAlive = server.requests.find((r) => r.route === 'events' && r.body.events.length === 0);
        expect(keepAlive.body.first).toBe(2);
        expect(nonEmptyKeepAlives).toEqual([]);
    });

    it('retries a batch while told to wait, and says hello at once when the game state changes', async () => {
        const { server, sender } = await setup({ sender: { waitRetryMs: 60_000 } });
        server.wait = 1_000;
        sender.start();
        await vi.waitFor(() => expect(sender.state().waiting).toBe(true));
        expect(server.helloCount()).toBe(1);
        game = { gameRunning: true, steamVRRunning: true };
        sender.gameStateChanged();
        await vi.waitFor(() => expect(server.helloCount()).toBe(2));
        expect(server.requests.findLast((r) => r.route === 'hello').body).toMatchObject({
            gameRunning: true,
            steamVRRunning: true
        });
        server.wait = 0;
        sender.gameStateChanged();
        // One initial event for each of the three hellos.
        await vi.waitFor(() => expect(server.received('stream-1').length).toBe(3));
        expect(sender.state().waiting).toBe(false);
        game = { gameRunning: false, steamVRRunning: false };
    });

    it('on restart carries the state events and crash lines into a new stream, after the replay', async () => {
        const server = fakeServer();
        const replayed: string[] = [];
        let context: Awaited<ReturnType<typeof setup>>;
        context = await setup({
            server,
            sender: {
                replay: async (cursor) => {
                    replayed.push(cursor);
                    // The reader replays the log from the cursor, as lines marked replayed.
                    await context.sender.append({ ...logLine(1), replay: true });
                    await context.sender.append({ ...logLine(2), replay: true });
                    return { newestAt: '2026-12-10T10:00:02.000Z' };
                }
            }
        });
        const { sender, outbox } = context;
        // Unsent when the server lost the stream: a state change inside the replayed span, one after it,
        // a log line, and a forwarded crash-relaunch line.
        server.fail = 1_000;
        sender.start();
        await sender.append(stateAt('2026-12-10T10:00:01.000Z', true));
        await sender.append(logLine(3));
        await sender.append(stateAt('2026-12-10T10:00:05.000Z', false));
        await sender.append(logLine(4, 'event'), { keep: true });
        expect(outbox.peek(10)).toHaveLength(4);

        server.fail = 0;
        server.restartNext = true;
        server.streams.set('stream-1', { lastN: 0, received: [] });
        sender.reconnect();
        await vi.waitFor(() => expect(server.received('stream-2').length).toBe(5));
        expect(replayed).toEqual([CURSOR]);
        expect(summary(server.received('stream-2'))).toEqual([
            '1:location',
            '2:location',
            '3:state',
            '4:event',
            '5:state:initial'
        ]);
        expect(server.received('stream-2')[2]).toMatchObject({ at: '2026-12-10T10:00:05.000Z' });
        expect(server.received('stream-1').every((event) => event.kind !== 'log' || event.item[2] !== 'event')).toBe(
            true
        );
        expect(sender.state().stream).toBe('stream-2');
        expect(context.identity.stream()).toBe('stream-2');
    });

    it('starts a new stream when the outbox is full, keeping only what the log cannot give again', async () => {
        const server = fakeServer();
        server.fail = 1_000;
        const { sender, outbox } = await setup({ server, caps: { maxEvents: 3 } });
        sender.start();
        await sender.append(stateAt('2026-12-10T10:00:01.000Z', true));
        await sender.append(logLine(2));
        await sender.append(logLine(3));
        await sender.append(logLine(4));
        expect(outbox.stream()).toBe('stream-2');
        expect(outbox.peek(10)).toEqual([]);
        expect(outbox.carried().map((entry) => entry.event.kind)).toEqual(['state']);
        // Until the replay, a replayable line is left to it and a kept one waits with the others.
        await sender.append(logLine(5));
        await sender.append(stateAt('2026-12-10T10:00:06.000Z', false));
        expect(outbox.carried()).toHaveLength(2);

        server.fail = 0;
        sender.reconnect();
        await vi.waitFor(() => expect(server.received('stream-2').length).toBe(3));
        expect(summary(server.received('stream-2'))).toEqual(['1:state', '2:state', '3:state:initial']);
    });

    it('discards the lines a failed replay stored, so the next replay does not store them twice', async () => {
        const server = fakeServer();
        let attempts = 0;
        let context: Awaited<ReturnType<typeof setup>>;
        context = await setup({
            server,
            sender: {
                replay: async () => {
                    attempts += 1;
                    await context.sender.append({ ...logLine(1), replay: true });
                    await context.sender.append({ ...logLine(2), replay: true });
                    if (attempts === 1) {
                        throw new Error('log folder unreadable');
                    }
                    return { newestAt: '2026-12-10T10:00:02.000Z' };
                }
            }
        });
        const { sender, outbox } = context;
        server.fail = 1_000;
        sender.start();
        await sender.append(stateAt('2026-12-10T10:00:05.000Z', false));
        await outbox.dropReplayable('stream-pending');
        server.fail = 0;
        sender.reconnect();
        await vi.waitFor(() => expect(attempts).toBe(2));
        await vi.waitFor(() => expect(sender.state().lastN).toBe(4));
        const stream = sender.state().stream;
        expect(stream).not.toBe('stream-pending');
        expect(summary(server.received(stream))).toEqual(['1:location', '2:location', '3:state', '4:state:initial']);
        // Nothing of the failed attempt reached the server.
        expect(server.received('stream-pending')).toEqual([]);
    });

    it('discards the lines of a replay the app stopped in the middle of, before replaying again', async () => {
        const files = memoryFiles();
        const before = await openOutbox(files);
        await before.useStream('stream-a');
        await before.append({ ...logLine(9), n: 1 });
        await before.dropReplayable('stream-b');
        // The replay had stored two lines when the app stopped.
        await before.append({ ...logLine(1), replay: true, n: 1 });
        await before.append({ ...logLine(2), replay: true, n: 2 });

        const replays: string[] = [];
        const { server, sender } = await setup({
            files,
            sender: {
                replay: async (cursor) => {
                    replays.push(cursor);
                    return { newestAt: null };
                }
            }
        });
        sender.start();
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial']);
        expect(server.received('stream-b')).toEqual([]);
        expect(replays).toEqual([CURSOR]);
    });

    it('drops an outbox with nothing kept when the server answers restart', async () => {
        const server = fakeServer();
        server.fail = 1_000;
        const { sender, outbox } = await setup({ server });
        sender.start();
        await sender.append(logLine(1));
        await sender.append(logLine(2));
        server.fail = 0;
        server.restartNext = true;
        server.streams.set('stream-1', { lastN: 0, received: [] });
        // The hello's own initial event is not carried either: the new stream gets its own.
        sender.reconnect();
        await vi.waitFor(() => expect(server.received('stream-2').length).toBe(1));
        expect(summary(server.received('stream-2'))).toEqual(['1:state:initial']);
        expect(outbox.carried()).toEqual([]);
    });

    it('treats a malformed reply as a failure and tries again', async () => {
        const server = fakeServer();
        server.malformed = 2;
        const { sender } = await setup({ server });
        sender.start();
        await vi.waitFor(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(server.helloCount()).toBe(3);
        expect(sender.state().failures).toBe(0);
    });

    it('reaches the main process through the preload bridge', async () => {
        const agent = {
            outboxRead: vi.fn(async () => ({ key: 'k', segments: [] })),
            outboxAppend: vi.fn(async () => ({ seq: 1, bytes: 10 })),
            outboxTrim: vi.fn(async () => undefined),
            deviceHello: vi.fn(async () => ({ transportError: 'refused' })),
            deviceEvents: vi.fn(async () => ({ transportError: 'refused' }))
        };
        const files = outboxFilesFrom(agent);
        await files.read();
        await files.append('k', [{}], true);
        await files.trim('k', [1]);
        const transport = deviceTransportFrom(agent);
        const hello = { deviceId: DEVICE, stream: 's', gameRunning: false, steamVRRunning: false };
        await transport.hello(hello);
        const batch = { ...hello, first: 1, events: [] };
        await transport.events(batch);
        expect(agent.outboxAppend).toHaveBeenCalledWith('k', [{}], true);
        expect(agent.outboxTrim).toHaveBeenCalledWith('k', [1]);
        expect(agent.deviceHello).toHaveBeenCalledWith(hello);
        expect(agent.deviceEvents).toHaveBeenCalledWith(batch);
    });
});

describe('the device identity', () => {
    it('makes a device id once, and keeps one stream per server', async () => {
        const storage = memoryStorage();
        storage.values.set('VRCX_DeviceStreams', 'not json');
        const first = await loadIdentity(storage, 'server-a', () => DEVICE);
        expect(first.deviceId).toBe(DEVICE);
        expect(first.stream()).toBeNull();
        await first.setStream('stream-a');
        const other = await loadIdentity(storage, 'server-b', () => 'unused');
        expect(other.deviceId).toBe(DEVICE);
        await other.setStream('stream-b');
        expect(JSON.parse(storage.values.get('VRCX_DeviceStreams'))).toEqual({
            'server-a': 'stream-a',
            'server-b': 'stream-b'
        });
        expect((await loadIdentity(storage, 'server-a')).stream()).toBe('stream-a');
    });
});
