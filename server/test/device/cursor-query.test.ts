/**
 * The cursor of a device the server has never seen: the newest game-log row
 * a log wrote, chosen by id as upstream chooses it, skipping the rows the
 * server stamped itself, and never more than 24 hours back.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { newestDeviceLogRowAt, unseenDeviceCursor } from '../../src/device/cursor-query.ts';
import { pruneDeviceTables, recordApiRow } from '../../src/device/store.ts';

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 10, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toJSON();

const TABLES = [
    'gamelog_location',
    'gamelog_join_leave',
    'gamelog_portal_spawn',
    'gamelog_event',
    'gamelog_video_play',
    'gamelog_resource_load'
];

let dir: string;
let handle: DatabaseHandle;

/** A row with only the columns the query reads; the others take their defaults. */
async function insert(table: string, id: number, createdAt: string) {
    await handle.sql.ExecuteNonQuery(`INSERT INTO ${table} (id, created_at) VALUES (@id, @createdAt)`, {
        '@id': id,
        '@createdAt': createdAt
    });
}

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-device-cursor-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
    await migrate(handle);
});

beforeEach(async () => {
    for (const table of TABLES) {
        await handle.sql.ExecuteNonQuery(`DELETE FROM ${table}`);
    }
    await handle.sql.ExecuteNonQuery('DELETE FROM device_api_location');
});

afterAll(async () => {
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('the newest row a device log wrote', () => {
    it('is none in an empty database, and the cursor is then 24 hours back', async () => {
        expect(await newestDeviceLogRowAt(handle.sql)).toBeNull();
        expect(await unseenDeviceCursor(handle.sql, NOW)).toBe(iso(NOW - 24 * HOUR));
    });

    it('is chosen by id, not by time, as upstream chooses it', async () => {
        await insert('gamelog_event', 1, iso(NOW - HOUR));
        // A later id with an earlier time: upstream takes this one.
        await insert('gamelog_event', 2, iso(NOW - 3 * HOUR));
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - 3 * HOUR));
    });

    it('is the latest of the six tables', async () => {
        for (const [i, table] of TABLES.entries()) {
            await insert(table, 1, iso(NOW - (10 - i) * HOUR));
        }
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - 5 * HOUR));
        expect(await unseenDeviceCursor(handle.sql, NOW)).toBe(iso(NOW - 5 * HOUR));
    });

    it('skips the world joins and closes the server stamped itself', async () => {
        await insert('gamelog_location', 1, iso(NOW - 4 * HOUR));
        await insert('gamelog_location', 2, iso(NOW - HOUR));
        await recordApiRow(handle.sql, { id: 2, createdAt: iso(NOW - HOUR), kind: 'apiLocation' });
        await insert('gamelog_join_leave', 1, iso(NOW - 3 * HOUR));
        await insert('gamelog_join_leave', 2, iso(NOW - 2 * HOUR));
        await recordApiRow(handle.sql, { id: 2, createdAt: iso(NOW - 2 * HOUR), kind: 'serverClose' });
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - 3 * HOUR));
    });

    it('does not confuse an id recorded for one table with the same id in the other', async () => {
        await insert('gamelog_location', 5, iso(NOW - HOUR));
        await recordApiRow(handle.sql, { id: 5, createdAt: iso(NOW - 2 * HOUR), kind: 'serverClose' });
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - HOUR));
    });

    it('is not hidden by a record whose id came back on a row a log wrote', async () => {
        // The API row is gone, and the location table, with no AUTOINCREMENT, hands its id out again.
        await recordApiRow(handle.sql, { id: 1, createdAt: iso(NOW - 3 * HOUR), kind: 'apiLocation' });
        await insert('gamelog_location', 1, iso(NOW - HOUR));
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - HOUR));
    });

    it('gives way to the 24-hour floor when it is older', async () => {
        await insert('gamelog_location', 1, iso(NOW - 30 * HOUR));
        expect(await newestDeviceLogRowAt(handle.sql)).toBe(iso(NOW - 30 * HOUR));
        expect(await unseenDeviceCursor(handle.sql, NOW)).toBe(iso(NOW - 24 * HOUR));
    });
});

describe('pruning against the game-log tables', () => {
    it('drops a record whose row is gone or whose id now names another row, and keeps the others', async () => {
        await insert('gamelog_location', 1, iso(NOW - HOUR));
        await recordApiRow(handle.sql, { id: 1, createdAt: iso(NOW - HOUR), kind: 'apiLocation' });
        await recordApiRow(handle.sql, { id: 2, createdAt: iso(NOW - HOUR), kind: 'apiLocation' });
        await insert('gamelog_location', 3, iso(NOW - HOUR));
        await recordApiRow(handle.sql, { id: 3, createdAt: iso(NOW - 2 * HOUR), kind: 'apiLocation' });
        await insert('gamelog_join_leave', 4, iso(NOW - HOUR));
        await recordApiRow(handle.sql, { id: 4, createdAt: iso(NOW - HOUR), kind: 'serverClose' });
        await recordApiRow(handle.sql, { id: 5, createdAt: iso(NOW - HOUR), kind: 'serverClose' });
        await pruneDeviceTables(handle.sql, NOW);
        const left = await handle.sql.Execute('SELECT kind, id FROM device_api_location ORDER BY kind, id');
        expect(left).toEqual([
            ['apiLocation', 1],
            ['serverClose', 4]
        ]);
    });
});
