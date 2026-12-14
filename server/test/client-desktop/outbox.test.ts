/**
 * The desktop's stored outbox (`client-desktop/device/outbox.ts`) over the
 * main process's real segment files: events survive a reopen, the caps
 * refuse only replayable events, a new stream keeps only what the log
 * cannot give again, and acknowledged segments are deleted whole.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openOutbox, type DeviceEvent, type OutboxFiles } from '../../../client-desktop/device/outbox.ts';

const require = createRequire(import.meta.url);
const { createOutboxFiles, serverKey } = require('../../../overlay/src-electron/deviceOutbox.js');

const KEY = serverKey('https://vrcx.example');

let root: string;
let opened: { read(key: string): Promise<unknown> }[] = [];

beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
});

afterEach(async () => {
    // A read closes the segment a run has open, as quitting the app does, so the folder can be removed.
    await Promise.all(opened.map((files) => files.read(KEY)));
    opened = [];
    rmSync(root, { recursive: true, force: true });
});

/** The bridge as the renderer sees it, over a fresh main-process file store: one per app run. */
function run(segmentMaxBytes?: number): OutboxFiles {
    const files = createOutboxFiles({ root, fs: fsPromises, segmentMaxBytes });
    opened.push(files);
    return {
        read: async () => ({ key: KEY, ...(await files.read(KEY)) }),
        append: (key, record, durable) => files.append(key, record, durable),
        trim: (key, seqs) => files.trim(key, seqs)
    };
}

const log = (n: number, type = 'location'): DeviceEvent => ({
    kind: 'log',
    n,
    replay: false,
    item: ['output_log.txt', `2026-12-10T10:00:${String(n % 60).padStart(2, '0')}Z`, type]
});
const state = (n: number, at = '2026-12-10T10:00:00Z', gameRunning = true): DeviceEvent => ({
    kind: 'state',
    n,
    at,
    initial: false,
    gameRunning,
    steamVRRunning: false
});
const numbers = (events: DeviceEvent[]) => events.map((event) => event.n);
const segments = () => readdirSync(path.join(root, KEY)).toSorted();

describe('the stored outbox', () => {
    it('keeps its stream and unacknowledged events across a reopen', async () => {
        const outbox = await openOutbox(run());
        expect(outbox.key).toBe(KEY);
        expect(outbox.stream()).toBeNull();
        await expect(outbox.append(log(1))).rejects.toThrow('no stream');
        await outbox.useStream('stream-a');
        await expect(outbox.useStream('stream-b')).rejects.toThrow('already has a stream');
        await outbox.append(log(1));
        await outbox.append(state(2));
        await outbox.append(log(3, 'event'), { keep: true });
        await outbox.append({ kind: 'notification-log', n: 4, item: ['f', 'dt', 'notification'] });

        const again = await openOutbox(run());
        expect(again.stream()).toBe('stream-a');
        expect(numbers(again.peek(10))).toEqual([1, 2, 3, 4]);
        expect(numbers(again.peek(2))).toEqual([1, 2]);
        expect(again.highestN()).toBe(4);
        expect(again.oldestLogEvent()?.n).toBe(1);
        expect(again.nonReplayable().map((entry) => [entry.event.kind, entry.keep])).toEqual([
            ['state', false],
            ['log', true]
        ]);
        expect(again.size().events).toBe(4);
    });

    // Decision 0012: an event the log cannot give again (a state event, a kept crash line, and every record that
    // carries or places them, or changes the stream) is fsynced before it counts as stored; a replayable line is
    // fsynced with the next batch. Each append is recorded with the durability the outbox asked for.
    it('asks for every kept event and every stream, carry, placement and gap record to be durable, and no line', async () => {
        const files = run();
        const writes: string[] = [];
        const outbox = await openOutbox({
            ...files,
            append: (key, record, durable) => {
                const { t, e, events } = record as { t: string; e?: DeviceEvent; events?: unknown[] };
                writes.push(`${t}${e ? `:${e.kind}` : ''}${events ? `:${events.length}` : ''}:${durable}`);
                return files.append(key, record, durable);
            }
        });
        await outbox.useStream('stream-a');
        await outbox.append(log(1));
        await outbox.append({ kind: 'notification-log', n: 2, item: ['f', 'dt', 'notification'] });
        await outbox.append(state(3));
        await outbox.append(log(4, 'event'), { keep: true });
        await outbox.dropReplayable('stream-b');
        await outbox.append(log(1));
        await outbox.carry({
            kind: 'state',
            at: '2026-12-10T11:00:00Z',
            initial: false,
            gameRunning: false,
            steamVRRunning: false
        });
        await outbox.placeCarried(
            outbox.carried().map((entry, i) => ({ event: { ...entry.event, n: 2 + i }, keep: entry.keep }))
        );
        await outbox.insertAhead(0, [{ event: log(1, 'player-joined'), keep: false }]);
        expect(writes).toEqual([
            's:true',
            'e:log:false',
            'e:notification-log:false',
            'e:state:true',
            'e:log:true',
            's:true',
            'e:log:false',
            'c:state:true',
            'p:3:true',
            'g:1:true'
        ]);
    });

    it('discards an event durably, and keeps it gone across a reopen', async () => {
        const files = run();
        const outbox = await openOutbox(files);
        await outbox.useStream('stream-a');
        await outbox.append(log(1));
        await outbox.append(state(2));
        await outbox.append(log(3));
        await outbox.discard(2);
        expect(numbers(outbox.peek(10))).toEqual([1, 3]);
        // The kept event is gone too, so a new stream does not carry it back.
        const again = await openOutbox(run());
        expect(numbers(again.peek(10))).toEqual([1, 3]);
        expect(again.nonReplayable()).toEqual([]);
        // A discard of an unknown number writes nothing and removes nothing.
        await again.discard(99);
        expect(numbers(again.peek(10))).toEqual([1, 3]);
    });

    it('forgets acknowledged events, deletes the segments that held only those, and keeps its highest number', async () => {
        const first = await openOutbox(run());
        await first.useStream('stream-a');
        await first.append(log(1));
        await first.append(log(2));
        const second = await openOutbox(run());
        await second.append(log(3));
        const third = await openOutbox(run());
        expect(segments()).toEqual(['00000001.seg', '00000002.seg']);

        await third.ackThrough(2);
        expect(numbers(third.peek(10))).toEqual([3]);
        expect(segments()).toEqual(['00000002.seg']);
        // Acknowledging everything keeps the newest segment, so the stream and its numbers survive.
        await third.ackThrough(3);
        await third.ackThrough(1);
        expect(third.peek(10)).toEqual([]);
        expect(third.oldestLogEvent()).toBeNull();
        expect(segments()).toEqual(['00000002.seg']);

        const fourth = await openOutbox(run());
        expect(fourth.stream()).toBe('stream-a');
        expect(fourth.highestN()).toBe(3);
    });

    it('refuses a replayable event at the event cap, but never a kept one', async () => {
        const outbox = await openOutbox(run(), { maxEvents: 3 });
        await outbox.useStream('stream-a');
        expect(await outbox.append(log(1))).toBe('stored');
        expect(await outbox.append(log(2))).toBe('stored');
        expect(await outbox.append(log(3))).toBe('stored');
        expect(await outbox.append(log(4))).toBe('full');
        expect(await outbox.append(state(4))).toBe('stored');
        expect(await outbox.append(log(5, 'event'), { keep: true })).toBe('stored');
        expect(numbers(outbox.peek(10))).toEqual([1, 2, 3, 4, 5]);
    });

    // A replay larger than the cap must not make the first live line after it start another stream and replay again
    // for ever: until the server acknowledges the replayed backlog, only the events after it count, so the outbox
    // still refuses at the cap's worth of new events, and keeps doing so after a reopen.
    it('counts only the events after an unacknowledged replay towards the cap', async () => {
        const outbox = await openOutbox(run(), { maxEvents: 3 });
        await outbox.useStream('stream-a');
        await outbox.dropReplayable('stream-b');
        for (let n = 1; n <= 5; n++) {
            expect(await outbox.append(log(n))).toBe('stored');
        }
        await outbox.placeCarried([]);
        expect(await outbox.append(log(6))).toBe('stored');
        expect(await outbox.append(log(7))).toBe('stored');
        expect(await outbox.append(log(8))).toBe('stored');
        expect(await outbox.append(log(9))).toBe('full');
        const reopened = await openOutbox(run(), { maxEvents: 3 });
        expect(await reopened.append(log(9))).toBe('full');
        // The backlog acknowledged, the cap counts everything again.
        await reopened.ackThrough(5);
        expect(await reopened.append(log(9))).toBe('full');
        await reopened.ackThrough(6);
        expect(await reopened.append(log(9))).toBe('stored');
    });

    it('refuses a replayable event at the byte cap', async () => {
        const outbox = await openOutbox(run(), { maxBytes: 300 });
        await outbox.useStream('stream-a');
        let n = 0;
        let result = 'stored';
        while (result === 'stored' && n < 50) {
            n += 1;
            result = await outbox.append(log(n));
        }
        expect(result).toBe('full');
        expect(outbox.size().bytes).toBeGreaterThanOrEqual(300);
        expect(await outbox.append(state(n))).toBe('stored');
    });

    it('drops only replayable events on overflow, carrying the kept ones unnumbered into a new stream', async () => {
        const outbox = await openOutbox(run(200));
        await outbox.useStream('stream-a');
        for (let n = 1; n <= 6; n++) {
            await outbox.append(n % 3 === 0 ? state(n, `2026-12-10T10:00:0${n}Z`) : log(n));
        }
        await outbox.append(log(7, 'event'), { keep: true });
        const before = segments().length;
        expect(before).toBeGreaterThan(1);

        await outbox.dropReplayable('stream-b');
        expect(outbox.stream()).toBe('stream-b');
        expect(outbox.peek(10)).toEqual([]);
        expect(outbox.highestN()).toBe(0);
        expect(outbox.replayPending()).toBe(true);
        const carried = outbox.carried();
        expect(carried.map((entry) => [entry.event.kind, 'n' in entry.event, entry.keep])).toEqual([
            ['state', false, false],
            ['state', false, false],
            ['log', false, true]
        ]);
        // The old stream's segments are deleted whole; only the new stream's record remains.
        expect(segments().length).toBe(1);

        await outbox.carry({
            kind: 'state',
            at: '2026-12-10T11:00:00Z',
            initial: false,
            gameRunning: false,
            steamVRRunning: false
        });
        const reopened = await openOutbox(run());
        expect(reopened.stream()).toBe('stream-b');
        expect(reopened.replayPending()).toBe(true);
        expect(reopened.carried()).toHaveLength(4);
        expect(reopened.nonReplayable()).toHaveLength(4);
    });

    it('places the carried events once, after the replayed lines, and the wait ends across a reopen', async () => {
        const outbox = await openOutbox(run());
        await outbox.useStream('stream-a');
        await outbox.append(state(1));
        await outbox.append(log(2));
        await outbox.dropReplayable('stream-b');
        await outbox.append(log(1));
        await outbox.append(log(2));
        await outbox.placeCarried(
            outbox.carried().map((entry) => ({ event: { ...entry.event, n: 3 }, keep: entry.keep }))
        );
        expect(outbox.replayPending()).toBe(false);
        expect(outbox.carried()).toEqual([]);
        expect(numbers(outbox.peek(10))).toEqual([1, 2, 3]);

        const reopened = await openOutbox(run());
        expect(reopened.replayPending()).toBe(false);
        expect(reopened.carried()).toEqual([]);
        expect(numbers(reopened.peek(10))).toEqual([1, 2, 3]);
        expect(reopened.peek(10)[2].kind).toBe('state');
    });

    it('discards an outbox with nothing kept when it starts a new stream', async () => {
        const outbox = await openOutbox(run());
        await outbox.useStream('stream-a');
        await outbox.append(log(1));
        await outbox.append(log(2));
        await outbox.dropReplayable('stream-b');
        expect(outbox.carried()).toEqual([]);
        expect(outbox.size().events).toBe(0);
        const reopened = await openOutbox(run());
        expect(reopened.stream()).toBe('stream-b');
        expect(reopened.peek(10)).toEqual([]);
        expect(reopened.replayPending()).toBe(true);
    });

    it('ignores records it does not recognise and records of an older stream, and reports damaged lines', async () => {
        // Records a newer or damaged outbox might hold; the main process would not write them itself.
        const records = [
            { t: 'e', s: 'stream-a', e: log(1) },
            { t: 'x', s: 'stream-a' },
            null,
            { t: 'e', s: 'stream-a', e: { kind: 'other', n: 2 } },
            { t: 'e', s: 'stream-a', e: { kind: 'log', n: 0 } },
            { t: 'e', s: 'stream-old', e: log(3) },
            { t: 's', s: 'stream-b', carry: 'nope', replay: false },
            { t: 'p', s: 'stream-a', events: [{ e: { kind: 'log' } }] },
            { t: 'c', s: 'stream-a', e: { kind: 'state' } },
            { e: log(4) }
        ];
        const warn = vi.fn();
        const outbox = await openOutbox(
            {
                read: async () => ({ key: KEY, segments: [{ seq: 1, bytes: 100, records, skipped: 2 }] }),
                append: async () => ({ seq: 2, bytes: 0 }),
                trim: async () => undefined
            },
            { warn }
        );
        expect(outbox.stream()).toBe('stream-a');
        expect(numbers(outbox.peek(10))).toEqual([1]);
        expect(outbox.carried()).toHaveLength(1);
        expect(outbox.size().skipped).toBe(2);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 damaged lines'));
    });

    it('refuses carried events and placement before there is a stream', async () => {
        const outbox = await openOutbox(run());
        await expect(
            outbox.carry({
                kind: 'state',
                at: '2026-12-10T10:00:00Z',
                initial: false,
                gameRunning: true,
                steamVRRunning: false
            })
        ).rejects.toThrow('no stream');
        await expect(outbox.placeCarried([])).rejects.toThrow('no stream');
        await expect(outbox.insertAhead(0, [])).rejects.toThrow('no stream');
    });

    it('puts lines ahead of the unsent events, moving them up, and keeps the move until they are acknowledged', async () => {
        // Small segments, so the moved events and the record that moves them sit in different files.
        const outbox = await openOutbox(run(200));
        await outbox.useStream('stream-a');
        await outbox.append(log(1));
        await outbox.append(log(2));
        await outbox.ackThrough(1);
        await outbox.append(state(3), { keep: true });
        await outbox.insertAhead(1, []);
        await outbox.insertAhead(1, [
            { event: log(2, 'player-joined'), keep: false },
            { event: log(3, 'player-joined'), keep: false }
        ]);
        expect(numbers(outbox.peek(10))).toEqual([2, 3, 4, 5]);
        expect(outbox.peek(10).map((event) => event.kind === 'log' && event.item[2])).toEqual([
            'player-joined',
            'player-joined',
            'location',
            false
        ]);
        expect(outbox.highestN()).toBe(5);
        await outbox.append(log(6));

        // Acknowledging the inserted lines must not delete the record that renumbered the events after them.
        await outbox.ackThrough(3);
        const again = await openOutbox(run(200));
        await again.ackThrough(3);
        expect(numbers(again.peek(10))).toEqual([4, 5, 6]);
        expect(again.peek(10)[1]).toMatchObject({ kind: 'state', n: 5 });
        expect(again.highestN()).toBe(6);
    });

    it('moves nothing until the last part of a gap is stored, and drops the parts of one cut short', async () => {
        const outbox = await openOutbox(run());
        await outbox.useStream('stream-a');
        await outbox.append(state(1), { keep: true });
        await outbox.insertAhead(0, [{ event: log(1, 'player-joined'), keep: false }], { gap: 'cut', more: true });
        expect(numbers(outbox.peek(10))).toEqual([1]);

        // The app stopped there: on reopen the part is ignored, and a later attempt is whole.
        const again = await openOutbox(run());
        expect(numbers(again.peek(10))).toEqual([1]);
        await again.insertAhead(0, [{ event: log(1, 'player-joined'), keep: false }], { gap: 'whole', more: true });
        await again.insertAhead(0, [{ event: log(2, 'player-left'), keep: false }], { gap: 'whole' });
        const expected = ['1:player-joined', '2:player-left', '3:state'];
        const named = (events: DeviceEvent[]) =>
            events.map((event) => `${event.n}:${event.kind === 'log' ? event.item[2] : event.kind}`);
        expect(named(again.peek(10))).toEqual(expected);
        expect(named((await openOutbox(run())).peek(10))).toEqual(expected);
    });
});
