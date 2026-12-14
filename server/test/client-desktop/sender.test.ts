/**
 * The desktop's device sender (`client-desktop/device/sender.ts`) against the
 * in-memory server of `doubles.ts`, under fake timers, so each wait the
 * sender makes (the keep-alive, the retry while told to wait, the back-off
 * and `Retry-After`) is measured, not only its order.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadIdentity } from '../../../client-desktop/device/identity.ts';
import { openOutbox, type DeviceEvent } from '../../../client-desktop/device/outbox.ts';
import {
    BACKOFF_FIRST_MS,
    KEEP_ALIVE_MS,
    SENDER_BATCH_MAX_BYTES,
    WAIT_RETRY_MS,
    createDeviceSender,
    limitBatchBytes,
    type DeviceSender,
    type SenderOptions
} from '../../../client-desktop/device/sender.ts';
import {
    DEVICE,
    KEY,
    advanceTo,
    eventually,
    fakeServer,
    memoryFiles,
    memoryStorage,
    type FakeServer
} from './doubles.ts';

const CURSOR = '2026-12-10T09:00:00.000Z';
/** The reader's replay when nothing is in the log since the cursor. */
const replayNothing = async () => ({ newestAt: null });

let senders: DeviceSender[] = [];

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(async () => {
    await Promise.all(senders.map((sender) => sender.stop()));
    senders = [];
    vi.useRealTimers();
});

let game = { gameRunning: false, steamVRRunning: false };

async function setup(
    options: {
        files?: ReturnType<typeof memoryFiles>;
        storage?: ReturnType<typeof memoryStorage>;
        server?: FakeServer;
        caps?: { maxEvents?: number };
        sender?: Partial<SenderOptions>;
    } = {}
) {
    const files = options.files ?? memoryFiles();
    const storage = options.storage ?? memoryStorage();
    const server = options.server ?? fakeServer(CURSOR);
    const outbox = await openOutbox(files, options.caps);
    const identity = await loadIdentity(storage, outbox.key);
    let streamCount = 0;
    const sender = createDeviceSender({
        transport: { hello: (body) => server.hello(body), events: (body) => server.events(body) },
        outbox,
        identity,
        gameState: () => game,
        replay: replayNothing,
        newStreamId: () => `stream-${++streamCount}`,
        ...options.sender
    });
    senders.push(sender);
    return { files, storage, server, outbox, identity, sender };
}

const logLine = (second: number, type = 'location') => ({
    kind: 'log' as const,
    replay: false,
    item: ['output_log.txt', `2026-12-10T10:00:${String(second % 60).padStart(2, '0')}.000Z`, type]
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

/** An outbox holding events `from` to `to` of `stream`, unsent, as a run the server could not reach left it. */
async function storedUnsent(stream: string, from: number, to: number) {
    const files = memoryFiles();
    const storage = memoryStorage();
    storage.values.set('VRCX_DeviceStreams', JSON.stringify({ [KEY]: stream }));
    const before = await openOutbox(files);
    await before.useStream(stream);
    for (let n = from; n <= to; n++) {
        await before.append({ ...logLine(n), n });
    }
    return { files, storage };
}

describe('the device sender', () => {
    // The channel's opening: hello first, then the initial state event and what the reader appends, in order,
    // with the stream id kept per server.
    it('says hello on start, then sends an initial state event and what is appended, in order', async () => {
        game = { gameRunning: true, steamVRRunning: false };
        const { server, sender, outbox, storage } = await setup();
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        await sender.append(logLine(1));
        await sender.append(logLine(2, 'player-joined'));
        await eventually(() => expect(server.received('stream-1')).toHaveLength(3));
        expect(server.requests[0]).toMatchObject({
            route: 'hello',
            body: { deviceId: DEVICE, stream: 'stream-1', gameRunning: true, steamVRRunning: false }
        });
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial', '2:location', '3:player-joined']);
        await eventually(() => expect(outbox.peek(10)).toEqual([]));
        expect(JSON.parse(storage.values.get('VRCX_DeviceStreams'))).toEqual({ [KEY]: 'stream-1' });
        expect(sender.state()).toMatchObject({ stream: 'stream-1', lastN: 3, seat: true, cursor: CURSOR });
        game = { gameRunning: false, steamVRRunning: false };
    });

    // Numbers the server has taken are never reused: events left unsent keep theirs, and new ones follow them.
    it('numbers new events after the unsent ones the outbox holds, renumbering none', async () => {
        const { files, storage } = await storedUnsent('stream-a', 101, 300);
        const server = fakeServer(CURSOR);
        server.streams.set('stream-a', { lastN: 100, received: [] });
        const { sender } = await setup({ files, storage, server });
        sender.start();
        await eventually(() => expect(sender.state().lastN).toBe(301));
        await sender.append(logLine(5));
        await eventually(() => expect(server.stream('stream-a').lastN).toBe(302));
        const received = server.received('stream-a');
        expect(numbers(received)).toEqual(Array.from({ length: 202 }, (_, i) => 101 + i));
        expect(summary(received).slice(-2)).toEqual(['301:state:initial', '302:location']);
    });

    // A backlog goes in batches of 500 from lastN + 1. The fake server refuses a batch larger than the protocol
    // allows, as the real one does, so a larger batch size would never get through.
    it('sends a backlog in batches of 500', async () => {
        const { files, storage } = await storedUnsent('stream-a', 1, 1_200);
        const server = fakeServer(CURSOR);
        server.streams.set('stream-a', { lastN: 0, received: [] });
        const { sender } = await setup({ files, storage, server });
        sender.start();
        await eventually(() => expect(server.stream('stream-a').lastN).toBe(1_201));
        const batches = server.batches().filter((batch) => batch.events.length > 0);
        expect(batches.map((batch) => [batch.first, batch.events.length])).toEqual([
            [1, 500],
            [501, 500],
            [1_001, 201]
        ]);
    });

    // An outbox lost while the stream id was kept: the server's nextN keeps numbers unique.
    it('takes the server’s nextN when the outbox was lost but the stream kept', async () => {
        const storage = memoryStorage();
        const server = fakeServer(CURSOR);
        server.streams.set('stream-a', { lastN: 40, received: [] });
        storage.values.set('VRCX_DeviceStreams', JSON.stringify({ [KEY]: 'stream-a' }));
        const { sender } = await setup({ storage, server });
        sender.start();
        await eventually(() => expect(server.stream('stream-a').lastN).toBe(41));
        expect(summary(server.received('stream-a'))).toEqual(['41:state:initial']);
    });

    // The rule that every retry begins with hello, so the server's lastN decides what is sent again.
    it('says hello again before retrying a failed request, on reconnect, and after the server was unavailable', async () => {
        const { server, sender } = await setup();
        server.unavailable = 1;
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(server.helloCount()).toBe(2);

        server.fail = 1;
        await sender.append(logLine(1));
        await eventually(() => expect(server.received('stream-1')).toHaveLength(3));
        // The failed batch is followed by a hello, and its initial event goes after the batch.
        const failed = server.failedAt.at(-1);
        expect(server.requests[failed].route).toBe('events');
        expect(server.requests[failed + 1].route).toBe('hello');
        expect(server.helloCount()).toBe(3);
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial', '2:location', '3:state:initial']);

        sender.reconnect();
        await eventually(() => expect(server.helloCount()).toBe(4));
        await eventually(() => expect(server.received('stream-1')).toHaveLength(4));
    });

    // An idle device tells the server it has caught up with an empty batch every 15 s, and only while it has
    // nothing to send.
    it('sends a keep-alive every 15 s, only while the outbox is empty', async () => {
        const { server, sender, outbox } = await setup();
        const keepAlivesWithEvents: number[] = [];
        const events = server.events.bind(server);
        server.events = async (body) => {
            if (body.events.length === 0 && outbox.peek(1).length > 0) {
                keepAlivesWithEvents.push(body.first);
            }
            return events(body);
        };
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        const idleFrom = server.requests.at(-1).at;
        const keepAlives = () => server.requests.filter((r) => r.route === 'events' && r.body.events.length === 0);
        await advanceTo(idleFrom + KEEP_ALIVE_MS - 1);
        expect(keepAlives()).toHaveLength(0);
        await advanceTo(idleFrom + KEEP_ALIVE_MS);
        expect(keepAlives().map((r) => r.at - idleFrom)).toEqual([KEEP_ALIVE_MS]);
        expect(keepAlives()[0].body.first).toBe(2);
        await advanceTo(idleFrom + 2 * KEEP_ALIVE_MS);
        expect(keepAlives()).toHaveLength(2);

        for (let second = 0; second < 5; second++) {
            await sender.append(logLine(second));
        }
        await eventually(() => expect(server.received('stream-1')).toHaveLength(6));
        expect(keepAlivesWithEvents).toEqual([]);
    });

    // A device told to wait asks again every 30 s, and says hello at once when its game state changes.
    it('retries a batch every 30 s while told to wait, and says hello at once when the game state changes', async () => {
        const { server, sender } = await setup();
        server.wait = 1_000;
        sender.start();
        await eventually(() => expect(sender.state().waiting).toBe(true));
        const first = server.batches().length;
        const toldAt = server.requests.at(-1).at;
        await advanceTo(toldAt + WAIT_RETRY_MS - 1);
        expect(server.batches()).toHaveLength(first);
        await advanceTo(toldAt + WAIT_RETRY_MS);
        expect(server.batches()).toHaveLength(first + 1);
        expect(server.requests.at(-1).at - toldAt).toBe(WAIT_RETRY_MS);
        expect(server.helloCount()).toBe(1);

        game = { gameRunning: true, steamVRRunning: true };
        sender.gameStateChanged();
        await vi.advanceTimersByTimeAsync(0);
        expect(server.helloCount()).toBe(2);
        expect(server.requests.findLast((r) => r.route === 'hello').body).toMatchObject({
            gameRunning: true,
            steamVRRunning: true
        });
        server.wait = 0;
        sender.gameStateChanged();
        await vi.advanceTimersByTimeAsync(0);
        // One initial event for each of the three hellos, the last at once.
        expect(server.received('stream-1').length).toBe(3);
        expect(sender.state().waiting).toBe(false);
        game = { gameRunning: false, steamVRRunning: false };
    });

    // After a failure the sender waits 1 s, then twice as long each time; a server's Retry-After, sent while it
    // starts, is followed instead.
    it('backs off by doubling after failures, and follows Retry-After', async () => {
        const server = fakeServer(CURSOR);
        server.fail = 3;
        const { sender } = await setup({ server });
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        const hellos = server.requests.filter((r) => r.route === 'hello').map((r) => r.at);
        expect(hellos.slice(1).map((at, i) => at - hellos[i])).toEqual([
            BACKOFF_FIRST_MS,
            2 * BACKOFF_FIRST_MS,
            4 * BACKOFF_FIRST_MS
        ]);

        server.unavailable = 1;
        server.retryAfter = 7;
        sender.reconnect();
        await vi.advanceTimersByTimeAsync(0);
        expect(server.helloCount()).toBe(5);
        const refusedAt = server.requests.at(-1).at;
        await advanceTo(refusedAt + 6_999);
        expect(server.helloCount()).toBe(5);
        await advanceTo(refusedAt + 7_000);
        expect(server.helloCount()).toBe(6);
        expect(server.requests.findLast((r) => r.route === 'hello').at - refusedAt).toBe(7_000);
    });

    // On restart the events the log cannot give again (state events, crash lines) go into the new stream after the
    // replay; a state event inside the replayed span is dropped, as the replay closes that play itself.
    it('on restart carries the state events and crash lines into a new stream, after the replay', async () => {
        const server = fakeServer(CURSOR);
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
        await eventually(() => expect(server.received('stream-2').length).toBe(5));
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

    // A full outbox starts a new stream that keeps only what the log cannot give again.
    it('starts a new stream when the outbox is full, keeping only what the log cannot give again', async () => {
        const server = fakeServer(CURSOR);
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
        await eventually(() => expect(server.received('stream-2').length).toBe(3));
        expect(summary(server.received('stream-2'))).toEqual(['1:state', '2:state', '3:state:initial']);
    });

    // A failed replay's lines would be stored twice by the next one, so they are dropped unsent.
    it('discards the lines a failed replay stored, so the next replay does not store them twice', async () => {
        const server = fakeServer(CURSOR);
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
        await eventually(() => expect(attempts).toBe(2));
        await eventually(() => expect(sender.state().lastN).toBe(4));
        const stream = sender.state().stream;
        expect(stream).not.toBe('stream-pending');
        expect(summary(server.received(stream))).toEqual(['1:location', '2:location', '3:state', '4:state:initial']);
        // Nothing of the failed attempt reached the server.
        expect(server.received('stream-pending')).toEqual([]);
    });

    // The same for a replay the app stopped in the middle of.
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
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(summary(server.received('stream-1'))).toEqual(['1:state:initial']);
        expect(server.received('stream-b')).toEqual([]);
        expect(replays).toEqual([CURSOR]);
    });

    // Nothing kept means nothing carried: the new stream starts with its own initial event only.
    it('drops an outbox with nothing kept when the server answers restart', async () => {
        const server = fakeServer(CURSOR);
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
        await eventually(() => expect(server.received('stream-2').length).toBe(1));
        expect(summary(server.received('stream-2'))).toEqual(['1:state:initial']);
        expect(outbox.carried()).toEqual([]);
    });

    // A reply that does not parse is a failure like any other, retried after a hello.
    it('treats a malformed reply as a failure and tries again', async () => {
        const server = fakeServer(CURSOR);
        server.malformed = 2;
        const { sender } = await setup({ server });
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        expect(server.helloCount()).toBe(3);
        expect(sender.state().failures).toBe(0);
    });

    // The server names a schema-invalid event; the sender drops it, starts a new stream, and goes on.
    it('discards an event the server refuses as schema-invalid, and continues on a new stream', async () => {
        const server = fakeServer(CURSOR);
        const { sender, outbox } = await setup({ server });
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        await sender.append({ kind: 'log', replay: false, item: ['too', 'short'] } as never);
        await eventually(() => expect(sender.state().stream).toBe('stream-2'));
        await eventually(() => expect(summary(server.received('stream-2'))).toEqual(['1:state:initial']));
        expect(server.all().some((event) => event.kind === 'log' && event.item.length < 3)).toBe(false);
        expect(outbox.peek(10)).toEqual([]);
        await sender.append(logLine(2));
        await eventually(() => expect(summary(server.received('stream-2'))).toEqual(['1:state:initial', '2:location']));
    });

    // A batch whose numbers do not follow one another is refused by the server; a new stream clears the bad numbering.
    it('starts a new stream when the server refuses a batch as misnumbered', async () => {
        const files = memoryFiles();
        const storage = memoryStorage();
        storage.values.set('VRCX_DeviceStreams', JSON.stringify({ [KEY]: 'stream-a' }));
        const before = await openOutbox(files);
        await before.useStream('stream-a');
        await before.append({ ...logLine(1), n: 1 });
        await before.append({ ...logLine(2), n: 3 });
        const server = fakeServer(CURSOR);
        server.streams.set('stream-a', { lastN: 0, received: [] });
        const { sender } = await setup({ files, storage, server });
        sender.start();
        await eventually(() => expect(summary(server.received('stream-1'))).toEqual(['1:state:initial']));
        expect(server.received('stream-a')).toEqual([]);
        expect(sender.state().stream).toBe('stream-1');
    });

    // A 413 with more than one event shrinks the batch and delivers every event; one event over the limit is dropped.
    it('shrinks a batch the server answers 413 to, and drops a single event too large for it', async () => {
        const server = fakeServer(CURSOR);
        // Room for one modest event, not two together, and not a huge one.
        const payload = 'x'.repeat(400);
        server.maxBodyBytes = 450;
        const { sender, outbox } = await setup({ server });
        sender.start();
        await eventually(() => expect(server.received('stream-1')).toHaveLength(1));
        const modest = (second: number, size = 100) => ({
            kind: 'log' as const,
            replay: false,
            item: [
                'output_log.txt',
                `2026-12-10T10:00:${String(second).padStart(2, '0')}.000Z`,
                'player-joined',
                'x'.repeat(size)
            ]
        });
        // Queue both events while the server is unreachable, then let them go together so the first batch is too large.
        server.down = true;
        await sender.append(modest(1));
        await sender.append(modest(2));
        expect(outbox.peek(10)).toHaveLength(2);
        server.down = false;
        sender.reconnect();
        await eventually(() => expect(outbox.peek(10)).toEqual([]));
        expect(server.batches().some((batch) => batch.events.length > 1)).toBe(true);

        const huge = {
            kind: 'log' as const,
            replay: false,
            item: ['output_log.txt', `2026-12-10T10:00:09.000Z`, 'player-joined', payload]
        };
        await sender.append(huge);
        await eventually(() => expect(sender.state().stream).toBe('stream-2'));
        await eventually(() => expect(summary(server.received('stream-2'))).toEqual(['1:state:initial']));
        await sender.append(modest(10, 20));
        await eventually(() => expect(server.received('stream-2').some((event) => event.kind === 'log')).toBe(true));
        expect(server.all().some((event) => event.kind === 'log' && event.item[3] === payload)).toBe(false);
    });
});

// A durable write whose fsync failed is written again, marked as a copy, in the next segment: a reopen keeps the copy
// only when the record itself is not there, so the game-state change reaches the server once, whether a failed fsync
// kept its bytes or dropped them (Linux can drop the dirty pages).
describe('a write that reached the file but was not synced', () => {
    it('counts as stored: sent once, on one stream, and found once after a reopen', async () => {
        const { createOutboxFiles, serverKey } = createRequire(import.meta.url)(
            '../../../overlay/src-electron/deviceOutbox.js'
        );
        const root = mkdtempSync(path.join(os.tmpdir(), 'unsynced-'));
        const key = serverKey('https://vrcx.example');
        let failSync = false;
        const fs = {
            ...fsPromises,
            open: async (...args: Parameters<typeof fsPromises.open>) => {
                const handle = await fsPromises.open(...args);
                handle.sync = async () => {
                    if (failSync) {
                        failSync = false;
                        throw new Error('EIO');
                    }
                };
                return handle;
            }
        };
        const run = () => {
            const files = createOutboxFiles({ root, fs, platform: 'win32', warn: () => undefined });
            return {
                files,
                bridge: {
                    read: async () => ({ key, ...(await files.read(key)) }),
                    append: (k: string, record: unknown, durable: boolean) => files.append(k, record, durable),
                    trim: (k: string, seqs: number[]) => files.trim(k, seqs)
                }
            };
        };
        try {
            const first = run();
            const { sender, server } = await setup({ files: first.bridge as never });
            await sender.append(logLine(1));
            failSync = true;
            await sender.append(stateAt('2026-12-10T10:00:01.000Z', true));
            await sender.append(stateAt('2026-12-10T10:00:02.000Z', false));
            const reopened = await openOutbox(run().bridge);
            expect(summary(reopened.peek(10))).toEqual(['1:location', '2:state', '3:state']);

            sender.start();
            await eventually(() => expect(server.received('stream-1')).toHaveLength(4));
            expect(summary(server.received('stream-1'))).toEqual([
                '1:location',
                '2:state',
                '3:state',
                '4:state:initial'
            ]);
            expect([...server.streams.keys()]).toEqual(['stream-1']);
            await sender.stop();
            await first.files.read(key);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps the copy when the failed fsync dropped the record', async () => {
        const { createOutboxFiles, serverKey } = createRequire(import.meta.url)(
            '../../../overlay/src-electron/deviceOutbox.js'
        );
        const root = mkdtempSync(path.join(os.tmpdir(), 'unsynced-'));
        const key = serverKey('https://vrcx.example');
        let failSync = false;
        const fs = {
            ...fsPromises,
            open: async (...args: Parameters<typeof fsPromises.open>) => {
                const handle = await fsPromises.open(...args);
                const write = handle.write.bind(handle);
                let lastWrite = 0;
                handle.write = (async (buffer: Buffer) => {
                    const result = await write(buffer);
                    lastWrite = result.bytesWritten;
                    return result;
                }) as never;
                handle.sync = async () => {
                    if (failSync) {
                        failSync = false;
                        // The pages of the last record are gone, as a failed fsync on Linux can leave them.
                        const file = String(args[0]);
                        const { size } = await fsPromises.stat(file);
                        await fsPromises.truncate(file, size - lastWrite);
                        throw new Error('EIO');
                    }
                };
                return handle;
            }
        };
        const run = () => {
            const files = createOutboxFiles({ root, fs, platform: 'win32', warn: () => undefined });
            return {
                files,
                bridge: {
                    read: async () => ({ key, ...(await files.read(key)) }),
                    append: (k: string, record: unknown, durable: boolean) => files.append(k, record, durable),
                    trim: (k: string, seqs: number[]) => files.trim(k, seqs)
                }
            };
        };
        try {
            const first = run();
            const { sender } = await setup({ files: first.bridge as never });
            await sender.append(logLine(1));
            failSync = true;
            await sender.append(stateAt('2026-12-10T10:00:01.000Z', true));
            await sender.append(stateAt('2026-12-10T10:00:02.000Z', false));
            const reopened = await openOutbox(run().bridge);
            expect(summary(reopened.peek(10))).toEqual(['1:location', '2:state', '3:state']);
            await sender.stop();
            await first.files.read(key);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

// One device id per installation, one stream id per server, both kept in VRCX.json.
describe('the device identity', () => {
    it('makes a device id once, and keeps one stream per server', async () => {
        const storage = memoryStorage();
        storage.values.delete('VRCX_DeviceId');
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

describe('limitBatchBytes', () => {
    const line = (size: number) => ({ text: 'x'.repeat(size) });

    it('keeps a batch that fits whole', () => {
        const events = [line(10), line(10), line(10)];
        expect(limitBatchBytes(events)).toEqual(events);
    });

    it('cuts a batch at the byte limit, so the server never answers 413 to the same batch again', () => {
        const events = Array.from({ length: 500 }, () => line(4 * 1024));
        const cut = limitBatchBytes(events);
        expect(cut.length).toBeGreaterThan(0);
        expect(cut.length).toBeLessThan(events.length);
        expect(JSON.stringify(cut).length).toBeLessThanOrEqual(SENDER_BATCH_MAX_BYTES);
        expect(cut).toEqual(events.slice(0, cut.length));
    });

    it('always sends the first event, however long it is', () => {
        const events = [line(SENDER_BATCH_MAX_BYTES * 2), line(1)];
        expect(limitBatchBytes(events)).toEqual([events[0]]);
    });
});
