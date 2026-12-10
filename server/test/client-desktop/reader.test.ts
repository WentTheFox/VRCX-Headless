/**
 * The desktop's device reader (`client-desktop/device/reader.ts`), with the
 * real sender and outbox, against the harness's fake `LogWatcher` and an
 * in-memory server that follows the device channel's rules.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeviceBatchType } from '../../../shared/protocol/device.ts';
import { loadIdentity, type IdentityStorage } from '../../../client-desktop/device/identity.ts';
import { openOutbox, type DeviceEvent, type OutboxFiles } from '../../../client-desktop/device/outbox.ts';
import {
    createDeviceReader,
    currentDeviceChannel,
    installDeviceReader,
    resetDeviceChannel
} from '../../../client-desktop/device/reader.ts';
import { createDeviceSender, type DeviceReply, type DeviceSender } from '../../../client-desktop/device/sender.ts';
import { createFakeLogWatcher, type LogItem } from '../harness/fake-logwatcher.ts';

const DEVICE = '0f8e6c0a-3a4b-4c5d-8e9f-0a1b2c3d4e5f';
const KEY = 'server-0000000000000000';
const BASE = Date.UTC(2026, 11, 10, 10, 0, 0);
const at = (second: number) => new Date(BASE + second * 1000).toISOString();
const line = (second: number, type = 'player-joined', file = 'output_log_a.txt', who = `p${second}`): LogItem => [
    file,
    at(second),
    type,
    who
];

function memoryFiles(): OutboxFiles {
    const segments = new Map<number, unknown[]>();
    let active = 1;
    return {
        async read() {
            active = Math.max(0, ...segments.keys()) + 1;
            return {
                key: KEY,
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
    const values = new Map<string, string>([['VRCX_DeviceId', DEVICE]]);
    return {
        values,
        Get: async (key) => values.get(key) ?? '',
        Set: async (key, value) => void values.set(key, value)
    };
}

/** The server's side: a cursor it answers, and what it processed per stream. */
function fakeServer(cursor: string) {
    const streams = new Map<string, { lastN: number; received: DeviceEvent[] }>();
    const server = {
        cursor,
        down: false,
        restartNext: false,
        hellos: 0,
        streams,
        async hello(body: { stream: string }): Promise<DeviceReply> {
            server.hellos += 1;
            if (server.down) {
                return { transportError: 'refused', error: 'down' };
            }
            const known = streams.get(body.stream) ?? { lastN: 0, received: [] };
            streams.set(body.stream, known);
            return {
                httpStatus: 200,
                body: { seat: true, cursor: server.cursor, lastN: known.lastN, nextN: known.lastN + 1 }
            };
        },
        async events(body: DeviceBatchType): Promise<DeviceReply> {
            if (server.down) {
                return { transportError: 'refused', error: 'down' };
            }
            const known = streams.get(body.stream);
            if (server.restartNext || !known || body.first > known.lastN + 1) {
                server.restartNext = false;
                return { httpStatus: 200, body: { restart: true } };
            }
            for (const event of body.events) {
                if (event.n > known.lastN) {
                    known.received.push(event);
                    known.lastN = event.n;
                }
            }
            return { httpStatus: 200, body: { acked: known.lastN } };
        },
        /** Everything processed, over every stream, last stream last. */
        all: () => [...streams.values()].flatMap((stream) => stream.received)
    };
    return server;
}

const summary = (events: DeviceEvent[]) =>
    events.map((event) =>
        event.kind === 'state'
            ? `state${event.initial ? ':initial' : `:${event.gameRunning ? 'run' : 'stop'}`}`
            : event.kind === 'log'
              ? event.item[3]
              : 'notification'
    );

let senders: DeviceSender[] = [];
afterEach(async () => {
    await Promise.all(senders.map((sender) => sender.stop()));
    senders = [];
    resetDeviceChannel();
    vi.unstubAllGlobals();
});

async function setup(
    options: {
        items?: LogItem[];
        cursor?: string;
        down?: boolean;
        storage?: ReturnType<typeof memoryStorage>;
        files?: OutboxFiles;
        now?: number;
        caps?: { maxEvents?: number };
    } = {}
) {
    const native = createFakeLogWatcher({ items: options.items });
    const game = { running: false };
    const appApi = { IsGameRunning: async () => game.running, IsSteamVRRunning: async () => false };
    const server = fakeServer(options.cursor ?? at(0));
    server.down = options.down === true;
    const storage = options.storage ?? memoryStorage();
    const outbox = await openOutbox(options.files ?? memoryFiles(), options.caps);
    const identity = await loadIdentity(storage, outbox.key);
    let clock = options.now ?? BASE + 3_600_000;
    const sleeps: number[] = [];
    const reader = createDeviceReader({
        native,
        game: appApi,
        outbox,
        storage,
        now: () => new Date(clock),
        sleep: async (ms) => {
            sleeps.push(ms);
            native.calls.push({ method: 'sleep', args: [ms] });
        }
    });
    let streams = 0;
    const sender = createDeviceSender({
        transport: { hello: (body) => server.hello(body), events: (body) => server.events(body) },
        outbox,
        identity,
        gameState: reader.gameState,
        replay: reader.replayFromCursor,
        afterHello: reader.afterHello,
        onHello: reader.onHello,
        onHelloFailed: reader.onHelloFailed,
        newStreamId: () => `stream-${++streams}`,
        keepAliveMs: 20,
        waitRetryMs: 20,
        backoffFirstMs: 5,
        backoffMaxMs: 20,
        log: (m, d) => process.env.READER_DEBUG && console.log(m, d)
    });
    senders.push(sender);
    reader.attach(sender);
    await reader.prepare();
    sender.start();
    /** Started with the server reachable: the initial event has been processed. */
    const online = async () => {
        await reader.started();
        await vi.waitFor(() => expect(summary(server.all())).toContain('state:initial'));
    };
    return {
        online,
        native,
        game,
        server,
        storage,
        outbox,
        reader,
        sender,
        sleeps,
        setClock: (ms: number) => {
            clock = ms;
        }
    };
}

const methods = (calls: { method: string }[]) => calls.map((call) => call.method);

describe('the device reader', () => {
    it("starts LogWatcher one second before the server's cursor, not upstream's date", async () => {
        const { native, reader, server } = await setup({ items: [line(5), line(20)], cursor: at(10) });
        await reader.SetDateTill('2020-01-01T00:00:00.000Z');
        expect(native.calls.find((call) => call.method === 'SetDateTill')?.args).toEqual([at(9)]);
        // Upstream's start-up drain gets the first pass; the outbox has the same lines once.
        expect(await reader.Get()).toEqual([line(20)]);
        expect(await reader.Get()).toEqual([]);
        await vi.waitFor(() => expect(summary(server.all())).toEqual(['p20', 'state:initial']));
        expect(server.all()[0]).toMatchObject({ kind: 'log', replay: true });
    });

    it('drops lines a renderer reload gets back from Get() that it already forwarded', async () => {
        const storage = memoryStorage();
        const first = await setup({ storage, cursor: at(0) });
        await first.reader.started();
        first.native.write([line(1), line(2)]);
        first.native.pass();
        await first.reader.tick();
        await vi.waitFor(() => expect(summary(first.server.all())).toEqual(['state:initial', 'p1', 'p2']));
        // The renderer reloads: the native LogWatcher keeps running, and its Get() list still holds both lines.
        await first.sender.stop();
        const files = memoryFiles();
        await (await openOutbox(files)).useStream('stream-1');
        const second = await setup({ storage, files, cursor: at(0) });
        // The same native object answers: give it the old one's list.
        second.native.write([line(1), line(2), line(3)]);
        second.native.pass();
        second.native.pass();
        await second.reader.started();
        const sent = () =>
            second.server
                .all()
                .filter((event) => event.kind === 'log')
                .map((event) => (event.kind === 'log' ? event.item[3] : ''));
        await vi.waitFor(() => expect(sent()).toEqual(['p3']));
    });

    it('drops live lines already taken from Get(), and hands upstream only new ones', async () => {
        const { native, reader, server } = await setup({ cursor: at(0) });
        await reader.started();
        native.write([line(1), line(2)]);
        native.pass();
        // Upstream drains Get() first; the same lines are in the live queue too.
        expect(await reader.Get()).toEqual([line(1), line(2)]);
        native.write([line(3, 'vrc-quit'), line(4, 'screenshot')]);
        native.pass();
        await reader.tick();
        expect((await reader.GetLogLines()).map((json) => JSON.parse(json)[3])).toEqual(['p3', 'p4']);
        // A screenshot is the desktop's own; vrc-quit ends a past play, so it is forwarded.
        await vi.waitFor(() => expect(summary(server.all())).toEqual(['state:initial', 'p1', 'p2', 'p3']));
        expect(server.all()[3]).toMatchObject({ replay: false });
    });

    it('stores game-state changes with the device time, before and without sign-in', async () => {
        const { game, reader, server, setClock } = await setup({ cursor: at(0) });
        await reader.started();
        setClock(BASE + 100_000);
        game.running = true;
        expect(await reader.tick()).toEqual({ gameRunning: true, steamVRRunning: false });
        await reader.tick();
        await vi.waitFor(() => expect(summary(server.all())).toEqual(['state:initial', 'state:run']));
        expect(server.all()[1]).toMatchObject({ at: new Date(BASE + 100_000).toISOString() });
    });

    it('forwards notification lines once, as notification-log events', async () => {
        const { native, reader, server, online } = await setup({ cursor: at(0) });
        await online();
        native.writeNotifications([line(1, 'notification')]);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        await vi.waitFor(() => expect(summary(server.all())).toEqual(['state:initial', 'notification']));
    });

    describe('started while the server is down', () => {
        it("reads from its own cursor, then replays only the gap the server's cursor shows, ahead of what it stored", async () => {
            const storage = memoryStorage();
            storage.values.set(
                'VRCX_DeviceReaderCursors',
                JSON.stringify({ [KEY]: { at: at(30), keys: [JSON.stringify(line(30))] } })
            );
            const files = memoryFiles();
            await (await openOutbox(files)).useStream('stream-1');
            const items = [line(10), line(20), line(30), line(40)];
            const { native, game, reader, sender, server, setClock } = await setup({
                items,
                storage,
                files,
                down: true,
                cursor: at(5)
            });
            await reader.started();
            // Its own cursor: the newest line it stored, at 30.
            expect(native.calls.find((call) => call.method === 'SetDateTill')?.args).toEqual([at(29)]);
            setClock(BASE + 50_000);
            game.running = true;
            native.write([line(45)]);
            native.pass();
            await reader.tick();

            server.down = false;
            sender.reconnect();
            await vi.waitFor(() =>
                expect(summary(server.all())).toEqual([
                    // The gap, numbered first: the server's cursor is older than the oldest stored line, 40.
                    'p10',
                    'p20',
                    'p30',
                    'p40',
                    'state:run',
                    'p45',
                    'state:initial'
                ])
            );
            expect(server.all().map((event) => event.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
            // The gap was read after Reset(), and only after the watcher's pass.
            const calls = methods(native.calls);
            expect(calls.slice(calls.lastIndexOf('Reset'), calls.lastIndexOf('Reset') + 3)).toEqual([
                'Reset',
                'sleep',
                'Get'
            ]);
        });

        it('reads nothing again when the server already has everything older than the outbox', async () => {
            const { native, game, reader, sender, server } = await setup({ down: true, cursor: at(100) });
            await reader.started();
            game.running = true;
            native.write([line(3_700)]);
            native.pass();
            await reader.tick();
            server.down = false;
            // The server has the oldest stored line already: nothing older is missing.
            server.cursor = at(3_700);
            sender.reconnect();
            await vi.waitFor(() => expect(summary(server.all())).toEqual(['state:run', 'p3700', 'state:initial']));
            expect(methods(native.calls)).not.toContain('Reset');
        });
    });

    describe('after a restart', () => {
        it('replays every log file from the cursor, drops kept state events inside it, then one initial', async () => {
            const { native, game, reader, sender, server, setClock, online } = await setup({ cursor: at(0) });
            await online();
            // Cut off: what follows stays unsent, in stream-1.
            server.down = true;
            setClock(BASE + 5_000);
            game.running = true;
            await reader.tick();
            native.write([line(10), line(20, 'vrc-quit')]);
            native.pass();
            await reader.tick();
            setClock(BASE + 25_000);
            game.running = false;
            await reader.tick();
            setClock(BASE + 28_000);
            game.running = true;
            await reader.tick();
            native.write([line(30, 'location', 'output_log_b.txt'), line(40, 'player-joined', 'output_log_b.txt')]);
            native.pass();
            setClock(BASE + 35_000);
            game.running = false;
            await reader.tick();

            // Back, but the server has lost the stream: a new one, and the log again from the cursor.
            server.down = false;
            server.restartNext = true;
            sender.reconnect();
            await vi.waitFor(() =>
                expect(summary(server.streams.get('stream-2')?.received ?? [])).toEqual([
                    'p10',
                    'p20',
                    'p30',
                    'p40',
                    // Every kept state event fell inside the replayed span (up to 40), which closes those plays itself.
                    'state:initial'
                ])
            );
            const replayed = server.streams.get('stream-2').received;
            expect(new Set(replayed.filter((event) => event.kind === 'log').map((event) => event.item[0]))).toEqual(
                new Set(['output_log_a.txt', 'output_log_b.txt'])
            );
            expect(replayed.every((event) => event.kind !== 'log' || event.replay)).toBe(true);
            expect(native.calls.findLast((call) => call.method === 'SetDateTill')?.args).toEqual([at(-1)]);
        });

        it('keeps a state event newer than every replayed line, after the replay', async () => {
            const { native, game, reader, sender, server, setClock, online } = await setup({ cursor: at(0) });
            await online();
            native.write([line(10)]);
            native.pass();
            await reader.tick();
            await vi.waitFor(() => expect(server.all()).toHaveLength(2));
            server.down = true;
            setClock(BASE + 90_000);
            game.running = true;
            await reader.tick();
            server.restartNext = true;
            server.down = false;
            native.write([line(20)]);
            native.pass();
            await reader.tick();
            sender.reconnect();
            await vi.waitFor(() =>
                expect(summary(server.streams.get('stream-2')?.received ?? [])).toEqual([
                    'p10',
                    'p20',
                    'state:run',
                    'state:initial'
                ])
            );
        });

        it('passes upstream the replayed lines it never saw live', async () => {
            const { native, game, reader, sender, server, online } = await setup({ cursor: at(0) });
            await online();
            server.down = true;
            // Written, but not yet read by the watcher thread when the stream is lost.
            native.write([line(10), line(11)]);
            game.running = true;
            await reader.tick();
            server.down = false;
            server.restartNext = true;
            sender.reconnect();
            // The first pass after Reset() fills only Get()'s list, so the live queue never gets these.
            await vi.waitFor(() => expect(summary(server.streams.get('stream-2')?.received ?? [])).toContain('p11'));
            expect((await reader.GetLogLines()).map((json) => JSON.parse(json)[3])).toEqual(['p10', 'p11']);
            native.pass();
            await reader.tick();
            expect(await reader.GetLogLines()).toEqual([]);
        });
    });
});

describe('installing the reader', () => {
    it('starts the channel and answers upstream through the reader', async () => {
        const files = memoryFiles();
        const server = fakeServer(at(0));
        const native = createFakeLogWatcher({ items: [line(5)] });
        const global = installDeviceReader({
            agent: {
                outboxRead: () => files.read(),
                outboxAppend: (key, records, durable) => files.append(key, records, durable),
                outboxTrim: (key, seqs) => files.trim(key, seqs),
                deviceHello: (body) => server.hello(body),
                deviceEvents: (body) => server.events(body)
            },
            native,
            game: { IsGameRunning: () => false, IsSteamVRRunning: () => false },
            storage: memoryStorage()
        });
        const channel = await currentDeviceChannel();
        senders.push(channel.sender);
        await global.SetDateTill(at(0));
        expect(await global.Get()).toEqual([line(5)]);
        await vi.waitFor(() => expect(summary(server.all())).toEqual(['p5', 'state:initial']));
        expect(channel.reader.holdsSeat()).toBe(true);
        expect(await global.GetLogLines()).toEqual([]);
        await global.Reset();
        expect(await global.GetNotificationLog(at(0))).toEqual([]);
    });

    it('falls back to the native LogWatcher when the channel cannot start', async () => {
        const native = createFakeLogWatcher({ items: [line(1)] });
        const agent = {
            outboxRead: async () => {
                throw new Error('no outbox');
            }
        };
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const global = installDeviceReader({
            agent: agent as never,
            native,
            game: { IsGameRunning: () => false, IsSteamVRRunning: () => false },
            storage: memoryStorage()
        });
        expect(await currentDeviceChannel()).toBeNull();
        await global.SetDateTill(at(0));
        expect(await global.Get()).toEqual([line(1)]);
        expect(await global.GetLogLines()).toEqual([]);
        await global.Reset();
        expect(await global.GetNotificationLog(at(0))).toEqual([]);
    });
});
