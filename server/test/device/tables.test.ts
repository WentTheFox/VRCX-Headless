/**
 * The device tables on a scratch database, migrated as `serve` migrates it:
 * created idempotently and upgraded from an older shape, a device row stored
 * whole, and pruning keeping the record of an API world join for as long as
 * its row exists, a server close for 24 hours, and a dead letter for 30 days.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import {
    addDeadLetter,
    DEAD_LETTER_LIFETIME_MS,
    forgetDevice,
    getDevice,
    listDevices,
    pruneDeviceTables,
    putDevice,
    recordApiRow,
    startDevicePruning,
    type DeviceRecord
} from '../../src/device/store.ts';
import { ensureDeviceTables } from '../../src/device/tables.ts';

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 10, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toJSON();

let dir: string;
let handle: DatabaseHandle;

const count = async (sql: string) => (await handle.sql.Execute(sql))[0][0];
const apiIds = async () =>
    (await handle.sql.Execute('SELECT kind, id FROM device_api_location ORDER BY kind, id')).map(
        (row) => `${row[0]}:${row[1]}`
    );

function device(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
    return {
        id: 'dev-a',
        name: 'Desk',
        platform: 'windows',
        lastContact: NOW,
        stream: 'stream-1',
        lastN: 41,
        nextN: 42,
        cursorSecond: iso(NOW - HOUR),
        cursorHashes: { '0123456789abcdef': 2 },
        replayMatched: { stream: 'stream-1', second: iso(NOW - HOUR), counts: { '0123456789abcdef': 1 } },
        replayContext: { location: 'wrld_a:1', file: 'output_log_2026-06-10_10-00-00.txt', players: ['A', 'B'] },
        sessionOpen: true,
        sessionMinor: '2026.06.10.3',
        sessionStartedAt: iso(NOW - 2 * HOUR),
        ...overrides
    };
}

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-device-tables-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
    await migrate(handle);
});

beforeEach(async () => {
    await handle.sql.ExecuteNonQuery('DELETE FROM device');
    await handle.sql.ExecuteNonQuery('DELETE FROM device_dead_letter');
    await handle.sql.ExecuteNonQuery('DELETE FROM device_api_location');
    await handle.sql.ExecuteNonQuery('DELETE FROM gamelog_location');
    await handle.sql.ExecuteNonQuery('DELETE FROM gamelog_join_leave');
});

afterAll(async () => {
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('the device tables', () => {
    it('are created when the database opens, and creating them again changes nothing', async () => {
        await putDevice(handle.sql, device());
        await ensureDeviceTables(handle.sql);
        await ensureDeviceTables(handle.sql);
        const tables = (
            await handle.sql.Execute(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'device%' ORDER BY name"
            )
        ).map((row) => row[0]);
        expect(tables).toEqual(['device', 'device_api_location', 'device_dead_letter']);
        expect(await getDevice(handle.sql, 'dev-a')).not.toBeNull();
    });

    // A database a branch build of the server already wrote: its tables lack the columns added since.
    it('gain the columns added since, on tables made before them', async () => {
        await handle.sql.ExecuteNonQuery('DROP TABLE device');
        await handle.sql.ExecuteNonQuery(
            'CREATE TABLE `device` (`id` TEXT PRIMARY KEY, `name` TEXT, `platform` TEXT, `last_contact` INTEGER, ' +
                '`stream` TEXT, `last_n` INTEGER NOT NULL DEFAULT 0, `next_n` INTEGER NOT NULL DEFAULT 1, ' +
                '`cursor_second` TEXT, `cursor_positions` TEXT, `replay_context` TEXT, ' +
                '`session_open` INTEGER NOT NULL DEFAULT 0, `session_minor` TEXT, `cursor_hashes` TEXT)'
        );
        await handle.sql.ExecuteNonQuery('DROP TABLE device_api_location');
        await handle.sql.ExecuteNonQuery(
            'CREATE TABLE `device_api_location` (`id` INTEGER NOT NULL, `created_at` TEXT NOT NULL, ' +
                '`kind` TEXT NOT NULL, PRIMARY KEY (`kind`, `id`))'
        );
        await ensureDeviceTables(handle.sql);
        await putDevice(handle.sql, device());
        expect(await getDevice(handle.sql, 'dev-a')).toEqual(device());
        await recordApiRow(handle.sql, { id: 9, createdAt: iso(NOW), kind: 'serverClose', userId: 'usr_a' });
        expect(await handle.sql.Execute('SELECT user_id FROM device_api_location')).toEqual([['usr_a']]);
    });
});

describe('a device row', () => {
    it('round-trips every column', async () => {
        const stored = device();
        await putDevice(handle.sql, stored);
        expect(await getDevice(handle.sql, 'dev-a')).toEqual(stored);
    });

    it('round-trips the empty values of a device that has only said hello', async () => {
        const fresh = device({
            name: null,
            platform: null,
            lastContact: null,
            stream: null,
            lastN: 0,
            nextN: 1,
            cursorSecond: null,
            cursorHashes: null,
            replayMatched: null,
            replayContext: null,
            sessionOpen: false,
            sessionMinor: null,
            sessionStartedAt: null
        });
        await putDevice(handle.sql, fresh);
        expect(await getDevice(handle.sql, 'dev-a')).toEqual(fresh);
    });

    it('is replaced whole by the next write', async () => {
        await putDevice(handle.sql, device());
        await putDevice(handle.sql, device({ lastN: 50, nextN: 51, sessionOpen: false }));
        expect(await listDevices(handle.sql)).toEqual([device({ lastN: 50, nextN: 51, sessionOpen: false })]);
    });

    it('reads unreadable JSON as no value', async () => {
        await putDevice(handle.sql, device());
        await handle.sql.ExecuteNonQuery("UPDATE device SET replay_matched = '{broken', replay_context = '['");
        const read = await getDevice(handle.sql, 'dev-a');
        expect(read?.replayMatched).toBeNull();
        expect(read?.replayContext).toBeNull();
    });

    it('is gone once forgotten, and forgetting it again says so', async () => {
        await putDevice(handle.sql, device());
        expect(await forgetDevice(handle.sql, 'dev-a')).toBe(true);
        expect(await getDevice(handle.sql, 'dev-a')).toBeNull();
        expect(await forgetDevice(handle.sql, 'dev-a')).toBe(false);
    });
});

/** Stores a game-log row of `table` with this id and time, as the row a record names. */
async function storeRow(table: 'gamelog_location' | 'gamelog_join_leave', id: number, createdAt: string) {
    await handle.sql.ExecuteNonQuery(
        table === 'gamelog_location'
            ? 'INSERT INTO gamelog_location (id, created_at, location, world_id, world_name, time, group_name) ' +
                  "VALUES (@id, @at, 'wrld_a:1', 'wrld_a', 'World A', 0, '')"
            : 'INSERT INTO gamelog_join_leave (id, created_at, type, display_name, location, user_id, time) ' +
                  "VALUES (@id, @at, 'OnPlayerLeft', 'Player', 'wrld_a:1', 'usr_a', 0)",
        { '@id': id, '@at': createdAt }
    );
}

describe('pruning', () => {
    // Nothing in an API world join says the server wrote it: without its record, a rebuild could take it for a log's.
    // Passing proves an old record is kept while its row exists, and dropped once the row is gone.
    it('keeps an API world join at any age while its row exists, and drops it once the row is gone', async () => {
        const createdAt = iso(NOW - 30 * HOUR);
        await storeRow('gamelog_location', 7, createdAt);
        await recordApiRow(handle.sql, { id: 7, createdAt, kind: 'apiLocation' });
        await recordApiRow(handle.sql, { id: 8, createdAt, kind: 'apiLocation' });
        await pruneDeviceTables(handle.sql, NOW + 30 * 24 * HOUR);
        expect(await apiIds()).toEqual(['apiLocation:7']);
    });

    // Each boundary is pinned on both sides: kept at exactly the lifetime, dropped a millisecond past it.
    it('drops a server close once it is over 24 hours old', async () => {
        await storeRow('gamelog_join_leave', 3, iso(NOW - 24 * HOUR - 1));
        await storeRow('gamelog_join_leave', 4, iso(NOW - 24 * HOUR));
        await recordApiRow(handle.sql, { id: 3, createdAt: iso(NOW - 24 * HOUR - 1), kind: 'serverClose' });
        await recordApiRow(handle.sql, { id: 4, createdAt: iso(NOW - 24 * HOUR), kind: 'serverClose' });
        await pruneDeviceTables(handle.sql, NOW);
        expect(await apiIds()).toEqual(['serverClose:4']);
    });

    it('keeps one record per row and kind, though the two kinds share ids', async () => {
        await recordApiRow(handle.sql, { id: 5, createdAt: iso(NOW), kind: 'apiLocation' });
        await recordApiRow(handle.sql, { id: 5, createdAt: iso(NOW), kind: 'apiLocation' });
        await recordApiRow(handle.sql, { id: 5, createdAt: iso(NOW), kind: 'serverClose' });
        expect(await apiIds()).toEqual(['apiLocation:5', 'serverClose:5']);
    });

    it('drops dead letters once they are over 30 days old', async () => {
        const letter = {
            deviceId: 'dev-a',
            stream: 'stream-1',
            n: 12,
            line: { type: 'log', item: ['2026-06-10', 'location'] },
            kind: 'threw' as const,
            error: 'boom'
        };
        await addDeadLetter(handle.sql, letter, NOW - DEAD_LETTER_LIFETIME_MS - 1);
        await addDeadLetter(
            handle.sql,
            { ...letter, n: 13, kind: 'storage', attempts: 3 },
            NOW - DEAD_LETTER_LIFETIME_MS
        );
        await pruneDeviceTables(handle.sql, NOW);
        expect(
            await handle.sql.Execute('SELECT device_id, stream, n, line, kind, error, attempts FROM device_dead_letter')
        ).toEqual([['dev-a', 'stream-1', 13, JSON.stringify(letter.line), 'storage', 'boom', 3]]);
    });

    it('runs at once and every interval until stopped, and logs a failure instead of throwing', async () => {
        vi.useFakeTimers();
        try {
            await recordApiRow(handle.sql, { id: 1, createdAt: iso(NOW - 30 * HOUR), kind: 'serverClose' });
            const fail = {
                Execute: vi.fn(),
                ExecuteJson: vi.fn(),
                ExecuteInsert: vi.fn(),
                ExecuteNonQuery: vi.fn().mockRejectedValue(new Error('disk full'))
            };
            const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
            const stopFailing = startDevicePruning(fail, { now: () => NOW });
            await vi.waitFor(() => expect(warn).toHaveBeenCalled());
            stopFailing();

            const stop = startDevicePruning(handle.sql, { now: () => NOW, intervalMs: HOUR });
            await vi.waitFor(async () => expect(await count('SELECT COUNT(*) FROM device_api_location')).toBe(0));
            await recordApiRow(handle.sql, { id: 2, createdAt: iso(NOW - 30 * HOUR), kind: 'serverClose' });
            await vi.advanceTimersByTimeAsync(HOUR);
            await vi.waitFor(async () => expect(await count('SELECT COUNT(*) FROM device_api_location')).toBe(0));
            stop();
            await recordApiRow(handle.sql, { id: 3, createdAt: iso(NOW - 30 * HOUR), kind: 'serverClose' });
            await vi.advanceTimersByTimeAsync(2 * HOUR);
            expect(await count('SELECT COUNT(*) FROM device_api_location')).toBe(1);
        } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
        }
    });
});
