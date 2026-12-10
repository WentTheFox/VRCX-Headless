import { describe, expect, it } from 'vitest';

import { createFakeLogWatcher, GET_BATCH, itemTime, type LogItem } from './fake-logwatcher.ts';

const FILE = 'output_log_2026-02-14_19-58-02.txt';

function line(second: number, type = 'event', ...args: string[]): LogItem {
    return [FILE, `2026-02-14T20:00:${String(second).padStart(2, '0')}.000Z`, type, ...args];
}

describe('fake LogWatcher', () => {
    it('reads nothing on its own thread until SetDateTill starts it', async () => {
        const watcher = createFakeLogWatcher({ items: [line(1)] });
        watcher.pass();
        expect(watcher.inspect()).toMatchObject({ list: 0, started: false });
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        watcher.pass();
        expect(watcher.inspect()).toMatchObject({ list: 1, started: true });
    });

    it('skips lines at or before the SetDateTill time', async () => {
        const watcher = createFakeLogWatcher({ items: [line(1), line(2), line(3)] });
        await watcher.SetDateTill('2026-02-14T20:00:02.000Z');
        expect(await watcher.Get()).toEqual([line(3)]);
    });

    it('fills only the list on the first pass, and both the list and the queue after it', async () => {
        const watcher = createFakeLogWatcher({ items: [line(1), line(2)] });
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        watcher.pass();
        expect(await watcher.GetLogLines()).toEqual([]);

        watcher.write([line(3)]);
        watcher.pass();
        expect(await watcher.GetLogLines()).toEqual([JSON.stringify(line(3))]);
        // The live line is in the list too, so the next Get() returns it again.
        expect(await watcher.Get()).toEqual([line(1), line(2), line(3)]);
    });

    it('drains the list with Get and the queue with GetLogLines', async () => {
        const watcher = createFakeLogWatcher();
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        watcher.pass();
        watcher.write([line(1)]);
        watcher.pass();
        expect(await watcher.Get()).toEqual([line(1)]);
        expect(await watcher.Get()).toEqual([]);
        expect(await watcher.GetLogLines()).toHaveLength(1);
        expect(await watcher.GetLogLines()).toEqual([]);
    });

    it('runs a pass inside Get, as the native call does', async () => {
        const watcher = createFakeLogWatcher();
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        watcher.write([line(1)]);
        expect(await watcher.Get()).toEqual([line(1)]);
    });

    it(`hands out at most ${GET_BATCH} lines per Get`, async () => {
        const items = Array.from({ length: GET_BATCH + 5 }, (_, i) => [
            FILE,
            new Date(Date.UTC(2026, 1, 14, 20) + i * 1000).toISOString(),
            'event'
        ]);
        const watcher = createFakeLogWatcher({ items });
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        expect(await watcher.Get()).toHaveLength(GET_BATCH);
        expect(await watcher.Get()).toHaveLength(5);
    });

    it('re-reads the whole log as a first pass after Reset, clearing the list', async () => {
        const watcher = createFakeLogWatcher({ items: [line(1), line(2)] });
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        watcher.pass();
        watcher.write([line(3)]);
        watcher.pass();
        expect(watcher.inspect()).toMatchObject({ list: 3, queue: 1 });

        await watcher.Reset();
        await watcher.SetDateTill('2026-02-14T20:00:01.000Z');
        watcher.write([line(4)]);
        watcher.pass();
        // The replay goes into the list only; the queue keeps what it already held.
        expect(watcher.inspect()).toMatchObject({ list: 3, queue: 1, firstRun: false });
        expect(await watcher.Get()).toEqual([line(2), line(3), line(4)]);
        expect(await watcher.GetLogLines()).toEqual([JSON.stringify(line(3))]);
    });

    it('does the reset at the next pass, so lines written before it are replayed', async () => {
        const watcher = createFakeLogWatcher({ items: [line(1)] });
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        expect(await watcher.Get()).toEqual([line(1)]);
        await watcher.Reset();
        expect(await watcher.Get()).toEqual([line(1)]);
    });

    it('answers GetNotificationLog from every notification at or after the time, without state', async () => {
        const watcher = createFakeLogWatcher({
            notifications: [line(1, 'notification', '{}'), line(5, 'notification', '{}')]
        });
        expect(await watcher.GetNotificationLog('2026-02-14T20:00:05.000Z')).toEqual([line(5, 'notification', '{}')]);
        expect(await watcher.GetNotificationLog('2026-02-14T20:00:00.000Z')).toHaveLength(2);
        watcher.writeNotifications([line(9, 'notification', '{}')]);
        expect(await watcher.GetNotificationLog('2026-02-14T20:00:00.000Z')).toHaveLength(3);
        // Notifications are not game-log lines.
        expect(await watcher.Get()).toEqual([]);
    });

    it('records every native call', async () => {
        const watcher = createFakeLogWatcher();
        await watcher.SetDateTill('2026-02-14T19:00:00.000Z');
        await watcher.Get();
        await watcher.Reset();
        expect(watcher.calls.map((call) => call.method)).toEqual(['SetDateTill', 'Get', 'Reset']);
    });

    // LogWatcher always writes a zone; a fixture without one would test a format the desktop never sends.
    it("reads a time in LogWatcher's format, and refuses one without a zone or that is not a time", () => {
        expect(itemTime('2026-02-14T20:00:00.000Z')).toBe(Date.UTC(2026, 1, 14, 20));
        expect(() => itemTime('2026-02-14T20:00:00')).toThrow(/Not a log time/);
        expect(() => itemTime('soon')).toThrow(/Not a log time/);
    });
});
