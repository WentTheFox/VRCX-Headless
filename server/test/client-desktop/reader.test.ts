/**
 * The desktop's device reader (`client-desktop/device/reader.ts`), with the
 * real sender and outbox, against the harness's fake `LogWatcher` and the
 * in-memory server of `doubles.ts`, under fake timers.
 *
 * The fake `LogWatcher` is wrapped to refuse a `Get()` made after
 * `SetDateTill()` or `Reset()` before the watcher thread's own pass: the
 * native object can corrupt its state or end its thread when two passes run
 * at once. The pass runs only when the reader waits the full
 * `READ_PASS_WAIT_MS`, so a shorter wait, or none, fails these tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadIdentity } from '../../../client-desktop/device/identity.ts';
import { openOutbox, type DeviceEvent, type OutboxFiles } from '../../../client-desktop/device/outbox.ts';
import {
    createDeviceReader,
    currentDeviceChannel,
    installDeviceReader
} from '../../../client-desktop/device/reader.ts';
import { INSERT_AHEAD_CHUNK, createDeviceSender, type DeviceSender } from '../../../client-desktop/device/sender.ts';
import { createFakeLogWatcher, type LogItem } from '../harness/fake-logwatcher.ts';
import {
    KEY,
    eventually,
    fakeServer,
    guardPassRace,
    settled,
    memoryFiles,
    memoryStorage,
    type FakeServer
} from './doubles.ts';

const BASE = Date.UTC(2026, 11, 10, 10, 0, 0);
const at = (second: number) => new Date(BASE + second * 1000).toISOString();
const line = (second: number, type = 'player-joined', file = 'output_log_a.txt', who = `p${second}`): LogItem => [
    file,
    at(second),
    type,
    who
];

const summary = (events: DeviceEvent[]) =>
    events.map((event) =>
        event.kind === 'state'
            ? `state${event.initial ? ':initial' : `:${event.gameRunning ? 'run' : 'stop'}`}`
            : event.kind === 'log'
              ? event.item[3]
              : 'notification'
    );

let senders: DeviceSender[] = [];
beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(async () => {
    await Promise.all(senders.map((sender) => sender.stop()));
    senders = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    const sleep = guardPassRace(native);
    const game = { running: false };
    const appApi = { IsGameRunning: async () => game.running, IsSteamVRRunning: async () => false };
    const server = fakeServer(options.cursor ?? at(0));
    server.down = options.down === true;
    const storage = options.storage ?? memoryStorage();
    const outbox = await openOutbox(options.files ?? memoryFiles(), options.caps);
    const identity = await loadIdentity(storage, outbox.key);
    let clock = options.now ?? BASE + 3_600_000;
    const reader = createDeviceReader({
        native,
        game: appApi,
        outbox,
        storage,
        now: () => new Date(clock),
        sleep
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
        newStreamId: () => `stream-${++streams}`
    });
    senders.push(sender);
    reader.attach(sender);
    await reader.prepare();
    sender.start();
    /** Started with the server reachable: the initial event has been processed. */
    const online = async () => {
        await reader.started();
        await eventually(() => expect(summary(server.all())).toContain('state:initial'));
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
        setClock: (ms: number) => {
            clock = ms;
        }
    };
}

const methods = (calls: { method: string }[]) => calls.map((call) => call.method);

// The reader's everyday rules: where the log starts, each line stored once, and upstream fed as by the native object.
describe('the device reader', () => {
    // The server's cursor decides what is read; upstream's own date only trims what it is handed.
    it("starts LogWatcher one second before the server's cursor, not upstream's date", async () => {
        const { native, reader, server } = await setup({ items: [line(5), line(20)], cursor: at(10) });
        await reader.SetDateTill('2020-01-01T00:00:00.000Z');
        expect(native.calls.find((call) => call.method === 'SetDateTill')?.args).toEqual([at(9)]);
        // Upstream's start-up drain gets the first pass; the outbox has the same lines once.
        expect(await reader.Get()).toEqual([line(20)]);
        expect(await reader.Get()).toEqual([]);
        await eventually(() => expect(summary(server.all())).toEqual(['p20', 'state:initial']));
        expect(server.all()[0]).toMatchObject({ kind: 'log', replay: true });
    });

    // A renderer reload must not store again what the outbox already holds.
    it('drops lines a renderer reload gets back from Get() that it already forwarded', async () => {
        const storage = memoryStorage();
        const first = await setup({ storage, cursor: at(0) });
        await first.reader.started();
        first.native.write([line(1), line(2)]);
        first.native.pass();
        await first.reader.tick();
        await eventually(() => expect(summary(first.server.all())).toEqual(['state:initial', 'p1', 'p2']));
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
        await eventually(() => expect(sent()).toEqual(['p3']));
    });

    // Every line after the first pass reaches both Get() and the live queue; each is stored and handed over once.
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
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'p1', 'p2', 'p3']));
        expect(server.all()[3]).toMatchObject({ replay: false });
    });

    // The server counts copies of a line in one second; so does the reader, or a live line logged twice would be
    // stored once live and twice by a later replay of the same log.
    it('stores every copy of a line logged twice in one second', async () => {
        const { native, reader, server } = await setup({ cursor: at(0) });
        await reader.started();
        native.write([line(1), line(1), line(2)]);
        native.pass();
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'p1', 'p1', 'p2']));
        // Upstream's Get() then reads the same three lines again: each copy is matched, and none is stored again.
        expect(await reader.Get()).toEqual([line(1), line(1), line(2)]);
        await reader.tick();
        expect(summary(server.all())).toEqual(['state:initial', 'p1', 'p1', 'p2']);
    });

    // The night clocks go back, LogWatcher stamps the first run of the repeated hour an hour ahead; the second run's
    // lines, earlier than those, must still be stored.
    it('stores live lines earlier than a run stamped ahead of the clock', async () => {
        const { native, reader, server } = await setup({ cursor: at(0), now: BASE + 3_600_000 });
        await reader.started();
        native.write([
            line(10, 'player-joined', 'output_log_a.txt', 'before'),
            line(7200, 'player-joined', 'output_log_a.txt', 'ahead-1'),
            line(7201, 'player-joined', 'output_log_a.txt', 'ahead-2')
        ]);
        native.pass();
        await reader.tick();
        // The clocks have gone back: the repeated hour's second run, at its right times.
        native.write([
            line(3000, 'player-joined', 'output_log_a.txt', 'back-1'),
            line(3001, 'player-joined', 'output_log_a.txt', 'back-2')
        ]);
        native.pass();
        await reader.tick();
        await eventually(() =>
            expect(summary(server.all())).toEqual(['state:initial', 'before', 'ahead-1', 'ahead-2', 'back-1', 'back-2'])
        );
        // The lines ahead are not stored again when Get() reads them too.
        await reader.Get();
        await reader.tick();
        expect(summary(server.all())).toHaveLength(6);
    });

    // A live line can arrive with a time earlier than the newest line already stored (a line read out of order).
    // It is stored once, and Get() reading it back later does not store it again.
    it('stores a live line whose time is earlier than the newest stored line, and stores it once', async () => {
        const { native, reader, server } = await setup({ cursor: at(0) });
        await reader.started();
        native.write([line(10)]);
        native.pass();
        await reader.tick();
        await eventually(() => expect(logged(server)).toEqual(['p10']));

        const earlier = line(5, 'player-joined', 'output_log_a.txt', 'earlier');
        native.write([earlier]);
        native.pass();
        await reader.tick();
        await eventually(() => expect(logged(server)).toEqual(['p10', 'earlier']));

        // A renderer reload reads both lines again, in the order they were read.
        expect(await reader.Get()).toEqual([line(10), earlier]);
        await reader.tick();
        expect(logged(server)).toEqual(['p10', 'earlier']);
    });

    // An NTP correction can set the clock back below the newest line stored: the lines after it are still new.
    it('stores lines after the clock went back below the newest line stored', async () => {
        const { native, reader, server, setClock } = await setup({ cursor: at(0), now: BASE + 7_200_000 });
        await reader.started();
        native.write([line(7000, 'player-joined', 'output_log_a.txt', 'fast-clock')]);
        native.pass();
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toContain('fast-clock'));
        setClock(BASE + 3_000_000);
        native.write([line(3000, 'player-joined', 'output_log_a.txt', 'after-correction')]);
        native.pass();
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toContain('after-correction'));
    });

    it('remembers the event lines it copied, so upstream’s row for one is not forwarded again', async () => {
        const { native, reader, server } = await setup({ cursor: at(0) });
        await reader.started();
        native.write([line(1, 'event', 'output_log_a.txt', 'Something happened')]);
        native.pass();
        await reader.tick();
        await vi.waitFor(() => expect(summary(server.all())).toContain('Something happened'));
        expect(reader.copiedEvent(at(1), 'Something happened')).toBe(true);
        expect(reader.copiedEvent(at(1), 'VRChat crashed, attempting to rejoin last instance')).toBe(false);
    });

    // A failed outbox write (a full disk, an I/O error) must not lose the line: it is stored at the next tick, in
    // order, and the saved cursor never passes a line the outbox does not hold, so a restart would read it again.
    // The failed write must not use up a number either: a skipped number is a gap, which the server answers with
    // `restart` and a full replay, so the lines must arrive on the first stream with no number missing.
    it('keeps a line whose append failed, stores it at the next tick, and saves no cursor past it', async () => {
        const inner = memoryFiles();
        let failNext = false;
        const files: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if (failNext && (record as { t: string }).t === 'e') {
                    failNext = false;
                    throw new Error('disk full');
                }
                return inner.append(key, record, durable);
            }
        };
        const { native, reader, server, storage, online } = await setup({ files, cursor: at(0) });
        await online();
        failNext = true;
        native.write([line(1), line(2)]);
        native.pass();
        await reader.tick();
        // Upstream gets the lines at once, whatever the outbox did.
        expect((await reader.GetLogLines()).map((json) => JSON.parse(json)[3])).toEqual(['p1', 'p2']);
        const saved = JSON.parse(storage.values.get('VRCX_DeviceReaderCursors') ?? '{}')[KEY];
        expect(saved?.at ? Date.parse(saved.at) < Date.parse(at(1)) : true).toBe(true);

        await reader.tick();
        await eventually(() => expect(logged(server)).toEqual(['p1', 'p2']));
        expect([...server.streams.keys()]).toEqual(['stream-1']);
        const sent = server.batches().filter((batch) => batch.events.length > 0);
        expect(sent.every((batch) => batch.stream === 'stream-1')).toBe(true);
        expect(sent.flatMap((batch) => batch.events.map((event) => event.n))).toEqual([1, 2, 3]);
        expect(await reader.GetLogLines()).toEqual([]);
        expect(JSON.parse(storage.values.get('VRCX_DeviceReaderCursors'))[KEY].at).toBe(at(2));
    });

    // A game start or stop is a state event stamped with this device's time, whether or not anyone is signed in.
    // A state event cannot be read again from the log: a failed write must keep it, with the time of the change,
    // and store it at the next tick.
    it('keeps a game-state change whose append failed, with its own time, for the next tick', async () => {
        const inner = memoryFiles();
        let failNext = false;
        const files: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if (failNext && (record as { t: string }).t === 'e') {
                    failNext = false;
                    throw new Error('disk full');
                }
                return inner.append(key, record, durable);
            }
        };
        const { game, reader, server, setClock, online } = await setup({ files, cursor: at(0) });
        await online();
        failNext = true;
        setClock(BASE + 100_000);
        game.running = true;
        expect(await reader.tick()).toEqual({ gameRunning: true, steamVRRunning: false });
        setClock(BASE + 101_000);
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'state:run']));
        expect(server.all()[1]).toMatchObject({ at: new Date(BASE + 100_000).toISOString() });
    });

    // While a state change waits after a failed write, lines read after it must wait too: otherwise a stop would be
    // stored after the next play's lines, and the server would apply it to the wrong play.
    it('stores no later line ahead of a game-state change whose append failed', async () => {
        const inner = memoryFiles();
        const disk = { full: false };
        const files: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if (disk.full && (record as { t: string }).t === 'e') {
                    throw new Error('disk full');
                }
                return inner.append(key, record, durable);
            }
        };
        const { native, game, reader, server, setClock, online } = await setup({ files, cursor: at(0) });
        await online();
        disk.full = true;
        setClock(BASE + 100_000);
        game.running = true;
        native.write([line(150)]);
        native.pass();
        await reader.tick();
        await vi.advanceTimersByTimeAsync(0);
        expect(summary(server.all())).toEqual(['state:initial']);
        disk.full = false;
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'state:run', 'p150']));
    });

    // A notification line whose write failed is not marked as stored, so upstream's next read stores it, once.
    it('stores a notification line whose append failed at the next read, once', async () => {
        const inner = memoryFiles();
        let failNext = false;
        const files: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if (failNext && (record as { t: string }).t === 'e') {
                    failNext = false;
                    throw new Error('disk full');
                }
                return inner.append(key, record, durable);
            }
        };
        const { native, reader, server, online } = await setup({ files, cursor: at(0) });
        await online();
        native.writeNotifications([line(1, 'notification')]);
        failNext = true;
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'notification']));
    });

    // A crash after lines were stored but before the cursor was saved: the next start must not store them again
    // (a second copy under a new number), whether the server has them yet or not.
    it('does not store again a line the outbox holds when the saved cursor is behind it', async () => {
        const storage = memoryStorage();
        storage.values.set(
            'VRCX_DeviceReaderCursors',
            JSON.stringify({ [KEY]: { at: at(10), keys: [JSON.stringify(line(10))] } })
        );
        const files = memoryFiles();
        const before = await openOutbox(files);
        await before.useStream('stream-1');
        await before.append({ kind: 'log', n: 1, replay: false, item: line(20) });
        const { server } = await setup({ items: [line(10), line(20), line(30)], storage, files, cursor: at(10) });
        await eventually(() => expect(logged(server)).toEqual(['p20', 'p30']));
        expect(server.all().map((event) => event.n)).toEqual([1, 2, 3]);
    });

    it('stores game-state changes with the device time, before and without sign-in', async () => {
        const { game, reader, server, setClock } = await setup({ cursor: at(0) });
        await reader.started();
        setClock(BASE + 100_000);
        game.running = true;
        expect(await reader.tick()).toEqual({ gameRunning: true, steamVRRunning: false });
        await reader.tick();
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'state:run']));
        expect(server.all()[1]).toMatchObject({ at: new Date(BASE + 100_000).toISOString() });
    });

    // Upstream asks for the notification log again and again; each line is stored once.
    it('forwards notification lines once, as notification-log events', async () => {
        const { native, reader, server, online } = await setup({ cursor: at(0) });
        await online();
        native.writeNotifications([line(1, 'notification')]);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        expect(await reader.GetNotificationLog(at(0))).toHaveLength(1);
        await eventually(() => expect(summary(server.all())).toEqual(['state:initial', 'notification']));
    });

    // S7: the log is read from the reader's own cursor while the server is down, and nothing is lost when it returns.
    describe('started while the server is down', () => {
        // The lines the server lacks go ahead of what was stored offline, numbered first.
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
            await eventually(() =>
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

        // S26's desktop half: each server has its own reader cursor in VRCX.json, so reading for one server
        // neither starts from nor moves another's.
        it("keeps each server's cursor apart", async () => {
            const OTHER = 'other.example-1111111111111111';
            const storage = memoryStorage();
            storage.values.set(
                'VRCX_DeviceReaderCursors',
                JSON.stringify({
                    [KEY]: { at: at(30), keys: [JSON.stringify(line(30))] },
                    [OTHER]: { at: at(500), keys: [JSON.stringify(line(500))] }
                })
            );
            const files = memoryFiles();
            await (await openOutbox(files)).useStream('stream-1');
            const here = await setup({ items: [line(30), line(40)], storage, files, down: true });
            await here.reader.started();
            expect(here.native.calls.find((call) => call.method === 'SetDateTill')?.args).toEqual([at(29)]);
            await here.reader.tick();
            const cursors = () => JSON.parse(storage.values.get('VRCX_DeviceReaderCursors'));
            expect(cursors()[KEY].at).toBe(at(40));
            expect(cursors()[OTHER]).toEqual({ at: at(500), keys: [JSON.stringify(line(500))] });
            await here.sender.stop();

            const otherFiles = memoryFiles(OTHER);
            await (await openOutbox(otherFiles)).useStream('stream-o');
            const there = await setup({ items: [line(40), line(600)], storage, files: otherFiles, down: true });
            await there.reader.started();
            expect(there.native.calls.find((call) => call.method === 'SetDateTill')?.args).toEqual([at(499)]);
            await there.reader.tick();
            expect(cursors()[OTHER].at).toBe(at(600));
            expect(cursors()[KEY].at).toBe(at(40));
        });

        // No gap, no second read of the log.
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
            await eventually(() => expect(summary(server.all())).toEqual(['state:run', 'p3700', 'state:initial']));
            expect(methods(native.calls)).not.toContain('Reset');
        });
    });

    // A `restart` from the server: a new stream, the log replayed from its cursor, kept events placed after it.
    describe('after a restart', () => {
        // The replay crosses log files, and state events inside it are dropped, as the replay closes those plays.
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
            await eventually(() =>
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

        // A state event after the replayed span is kept, after it.
        it('keeps a state event newer than every replayed line, after the replay', async () => {
            const { native, game, reader, sender, server, setClock, online } = await setup({ cursor: at(0) });
            await online();
            native.write([line(10)]);
            native.pass();
            await reader.tick();
            await eventually(() => expect(server.all()).toHaveLength(2));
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
            await eventually(() =>
                expect(summary(server.streams.get('stream-2')?.received ?? [])).toEqual([
                    'p10',
                    'p20',
                    'state:run',
                    'state:initial'
                ])
            );
        });

        // An overflow whose replay is larger than the outbox's cap: the replay must fit in the one new stream, not
        // start another and replay again for ever, and the kept state event must survive. A live line read while
        // the server holds the backlog unacknowledged (here, told to wait) must not start another stream either.
        it('replays a log larger than the outbox cap into one new stream, keeping its state events', async () => {
            const { native, game, reader, sender, server, setClock, online } = await setup({
                cursor: at(0),
                caps: { maxEvents: 3 }
            });
            await online();
            server.down = true;
            setClock(BASE + 90_000);
            game.running = true;
            await reader.tick();
            native.write([line(1), line(2), line(3), line(4), line(5)]);
            native.pass();
            // The third line fills the outbox: a new stream, the lines left to the replay.
            await reader.tick();
            server.down = false;
            server.wait = 1_000;
            sender.reconnect();
            await eventually(() => expect(sender.state().waiting).toBe(true));
            native.write([line(6)]);
            native.pass();
            await reader.tick();
            server.wait = 0;
            await eventually(() =>
                expect(summary(server.received('stream-2'))).toEqual([
                    'p1',
                    'p2',
                    'p3',
                    'p4',
                    'p5',
                    'state:run',
                    'state:initial',
                    'p6'
                ])
            );
            expect(server.streams.has('stream-3')).toBe(false);
        });

        // The first pass after Reset() skips the live queue; upstream must still get the lines it never saw.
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
            await eventually(() => expect(summary(server.streams.get('stream-2')?.received ?? [])).toContain('p11'));
            expect((await reader.GetLogLines()).map((json) => JSON.parse(json)[3])).toEqual(['p10', 'p11']);
            native.pass();
            await reader.tick();
            expect(await reader.GetLogLines()).toEqual([]);
        });
    });
});

/** Lines of the log the server lacks after an offline start, and the outbox holding its unsent events. */
const GAP_LOG = [line(10), line(20), line(30)];

/** The logged events of every stream, in the order the server processed them. */
const logged = (server: FakeServer) => summary(server.all()).filter((name) => name !== 'state:initial');

// The offline start's gap, through closes, crashes and failures: it is stored once, whole, ahead of the rest.
describe('a gap found after an offline start', () => {
    async function offlineRun(storage: ReturnType<typeof memoryStorage>, files: OutboxFiles, extra = {}) {
        const run = await setup({ items: GAP_LOG, storage, files, down: true, cursor: at(0), ...extra });
        await run.reader.started();
        run.setClock(BASE + 3_700_000);
        run.game.running = true;
        await run.reader.tick();
        await run.sender.stop();
        return run;
    }

    // The gap's bound is saved with the cursor, so the next start still reads it.
    it('is still read when the app was closed before the server answered', async () => {
        const storage = memoryStorage();
        const files = memoryFiles();
        await (await openOutbox(files)).useStream('stream-1');
        await offlineRun(storage, files);

        const next = await setup({ items: GAP_LOG, storage, files, cursor: at(0) });
        await eventually(() => expect(logged(next.server)).toEqual(['p10', 'p20', 'p30', 'state:run']));
        expect(next.server.all().map((event) => event.n)).toEqual([1, 2, 3, 4, 5]);
        expect(JSON.parse(storage.values.get('VRCX_DeviceReaderCursors'))[KEY].gapBound).toBeUndefined();
    });

    // A gap larger than one record is stored in parts; a crash between them must leave the outbox as it was, and
    // the next start must store the whole gap once.
    it('is read whole when the app stopped between its parts', async () => {
        const big = Array.from({ length: INSERT_AHEAD_CHUNK + 1 }, (_, i) => line(10 + i));
        const storage = memoryStorage();
        const inner = memoryFiles();
        await (await openOutbox(inner)).useStream('stream-1');
        const offline = await setup({ items: big, storage, files: inner, down: true, cursor: at(0) });
        await offline.reader.started();
        offline.setClock(BASE + 3_700_000);
        offline.game.running = true;
        await offline.reader.tick();
        await offline.sender.stop();

        // The process dies once the first part of the gap is on disk.
        let parts = 0;
        const dying: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if ((record as { t: string }).t === 'g' && ++parts > 1) {
                    throw new Error('the app stopped');
                }
                return inner.append(key, record, durable);
            }
        };
        const crashed = await setup({ items: big, storage, files: dying, cursor: at(0) });
        await eventually(() => expect(parts).toBeGreaterThan(1));
        await crashed.sender.stop();
        expect(crashed.server.all()).toEqual([]);

        const next = await setup({ items: big, storage, files: inner, cursor: at(0) });
        await eventually(() => expect(logged(next.server).at(-1)).toBe('state:run'));
        expect(logged(next.server)).toEqual([...big.map((item) => item[3]), 'state:run']);
        expect(next.server.all().map((event) => event.n)).toEqual(
            Array.from({ length: big.length + 2 }, (_, i) => i + 1)
        );
    });

    // A failed reconcile leaves the bound, so the next hello tries again.
    // The reconcile stores the lines read before it; a game-state change still waiting after a failed write must go
    // before them, or a stop would land after the next play's lines.
    it('stores a waiting game-state change before the lines it reads', async () => {
        const inner = memoryFiles();
        await (await openOutbox(inner)).useStream('stream-1');
        const disk = { full: false };
        const files: OutboxFiles = {
            ...inner,
            append: async (key, record, durable) => {
                if (disk.full && (record as { t: string }).t === 'e') {
                    throw new Error('disk full');
                }
                return inner.append(key, record, durable);
            }
        };
        const run = await setup({ items: GAP_LOG, files, down: true, cursor: at(0) });
        await run.reader.started();
        disk.full = true;
        run.setClock(BASE + 3_700_000);
        run.game.running = true;
        run.native.write([line(3_800)]);
        run.native.pass();
        await run.reader.tick();
        disk.full = false;
        run.server.down = false;
        run.sender.reconnect();
        await eventually(() => expect(logged(run.server)).toEqual(['p10', 'p20', 'p30', 'state:run', 'p3800']));
    });

    it('is read again on the next hello when its reconcile throws', async () => {
        const storage = memoryStorage();
        const files = memoryFiles();
        await (await openOutbox(files)).useStream('stream-1');
        const run = await setup({ items: GAP_LOG, storage, files, down: true, cursor: at(0) });
        await run.reader.started();
        run.game.running = true;
        await run.reader.tick();
        const reset = run.native.Reset;
        let failures = 1;
        run.native.Reset = async () => {
            if (failures-- > 0) {
                throw new Error('LogWatcher is busy');
            }
            return reset();
        };
        run.server.down = false;
        await eventually(() => expect(logged(run.server)).toEqual(['p10', 'p20', 'p30', 'state:run']));
    });

    // With no cursor stored, the gap still goes before the state events stored offline.
    it('goes ahead of the stored state events when nothing was forwarded before', async () => {
        const { reader, game, server } = await setup({ items: GAP_LOG, down: true, cursor: at(0) });
        await reader.started();
        game.running = true;
        await reader.tick();
        server.down = false;
        await eventually(() => expect(logged(server)).toEqual(['p10', 'p20', 'p30', 'state:run']));
    });
});

// Starting LogWatcher: a failed start is retried, and upstream is never left waiting on it.
describe('starting the log', () => {
    // Upstream's start-up drain gets the first pass exactly once, whichever way it arrives.
    it('tries again at the next hello when the start fails, and never leaves upstream waiting', async () => {
        const { native, reader, server } = await setup({ items: [line(5)], cursor: at(0) });
        const setDateTill = native.SetDateTill;
        let failures = 1;
        native.SetDateTill = async (date) => {
            if (failures-- > 0) {
                throw new Error('LogWatcher is not ready');
            }
            return setDateTill(date);
        };
        // Upstream gets an answer even before a start has worked, and its drain is answered too.
        await reader.SetDateTill(at(0));
        const fromGet = await reader.Get();
        await eventually(() => expect(summary(server.all())).toEqual(['p5', 'state:initial']));
        expect(failures).toBeLessThan(0);
        // Whichever way it reaches upstream, the first pass does so once.
        const live = await reader.GetLogLines();
        expect([...fromGet.map((item) => JSON.stringify(item)), ...live]).toEqual([JSON.stringify(line(5))]);
    });

    // Upstream already has the lines up to its date; the server still gets all of them.
    it("hands upstream's start-up drain only the lines after its own date", async () => {
        const { reader, server } = await setup({ items: [line(5), line(10), line(20)], cursor: at(0) });
        await reader.SetDateTill(at(10));
        expect(await reader.Get()).toEqual([line(20)]);
        expect(await reader.Get()).toEqual([]);
        // The server still gets every line after its own cursor.
        await eventually(() => expect(logged(server)).toEqual(['p5', 'p10', 'p20']));
    });
});

// `window.LogWatcher` as the desktop installs it.
describe('installing the reader', () => {
    // Installed, upstream's calls go through the reader and the channel starts.
    it('starts the channel and answers upstream through the reader', async () => {
        const files = memoryFiles();
        const server = fakeServer(at(0));
        const native = createFakeLogWatcher({ items: [line(5)] });
        const global = installDeviceReader({
            agent: {
                outboxRead: () => files.read(),
                outboxAppend: (key, record, durable) => files.append(key, record, durable),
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
        // The reader's own wait for the watcher thread's pass is a real two-second timer here.
        await settled(global.SetDateTill(at(0)));
        expect(await global.Get()).toEqual([line(5)]);
        await eventually(() => expect(summary(server.all())).toEqual(['p5', 'state:initial']));
        expect(channel.reader.holdsSeat()).toBe(true);
        expect(await global.GetLogLines()).toEqual([]);
        await global.Reset();
        expect(await global.GetNotificationLog(at(0))).toEqual([]);
    });

    // A channel that cannot start leaves the game log on this desktop, as before.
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
