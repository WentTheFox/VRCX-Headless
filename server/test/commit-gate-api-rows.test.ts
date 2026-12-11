/**
 * The commit gate records the world joins the server writes from VRChat's
 * API, so a device's log replay neither starts after them nor keeps them
 * beside the same visit from the log. A desktop's own write, and a line the
 * server ingests from a device, are not recorded.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import { apiRowRecorder } from '../src/device/api-rows.ts';
import { runInIngestContext } from '../src/ingest/context.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';

let dir: string;
let handle: DatabaseHandle;

let stamp = 0;
function locationEntry(location = 'wrld_api:1') {
    return {
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, stamp++)).toJSON(),
        location,
        worldId: location.split(':')[0],
        worldName: 'World',
        time: 0,
        groupName: ''
    };
}

const recorded = async () =>
    (await handle.sql.Execute('SELECT id, created_at, kind FROM device_api_location ORDER BY id')).map((row) => ({
        id: row[0],
        createdAt: row[1],
        kind: row[2]
    }));

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-gate-api-rows-'));
    handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker',
        publish: () => {}
    });
    await migrate(handle);
});

afterEach(async () => {
    vi.restoreAllMocks();
    await handle.sql.ExecuteNonQuery('DELETE FROM device_api_location');
});

afterAll(async () => {
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('a world join the server writes', () => {
    it('is recorded once, with its id and time', async () => {
        const entry = locationEntry();
        const row = await handle.database.addGamelogLocationToDatabase(entry);
        // The same row again stores nothing, so records nothing.
        expect(await handle.database.addGamelogLocationToDatabase(entry)).toBeUndefined();
        expect(await recorded()).toEqual([{ id: row.rowId, createdAt: entry.created_at, kind: 'apiLocation' }]);
    });

    it('is not recorded when a client wrote it', async () => {
        await runAsRpcClient('client-aaaaaaaa', () => handle.database.addGamelogLocationToDatabase(locationEntry()));
        expect(await recorded()).toEqual([]);
    });

    it('is not recorded when it came from a device log line', async () => {
        await runInIngestContext({ deviceId: 'dev-a', stream: 'stream-1', n: 1 }, () =>
            handle.database.addGamelogLocationToDatabase(locationEntry())
        );
        expect(await recorded()).toEqual([]);
    });
});

describe('the recorder', () => {
    it('ignores other writers and results that name no stored row', async () => {
        const sql = { ...handle.sql, ExecuteNonQuery: vi.fn() };
        const record = apiRowRecorder(sql);
        await record('addGamelogEventToDatabase', { rowId: 1, created_at: '2026-01-01T00:00:00.000Z' });
        await record('addGamelogLocationToDatabase', undefined);
        await record('addGamelogLocationToDatabase', { rowId: 0, created_at: '2026-01-01T00:00:00.000Z' });
        await record('addGamelogLocationToDatabase', { rowId: 1 });
        expect(sql.ExecuteNonQuery).not.toHaveBeenCalled();
    });

    it('fails the write, storing neither the row nor its record, when the record fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const execute = handle.sql.ExecuteNonQuery.bind(handle.sql);
        vi.spyOn(handle.sql, 'ExecuteNonQuery').mockImplementation((sql, args) =>
            sql.includes('device_api_location') ? Promise.reject(new Error('disk full')) : execute(sql, args)
        );
        // An unmarked API join would be taken for a log's row by an unseen device's cursor.
        await expect(handle.database.addGamelogLocationToDatabase(locationEntry('wrld_unmarked:1'))).rejects.toThrow(
            'disk full'
        );
        vi.restoreAllMocks();
        const rows = await handle.sql.Execute(
            "SELECT count(*) FROM gamelog_location WHERE location = 'wrld_unmarked:1'"
        );
        expect(rows[0][0]).toBe(0);
        expect(await recorded()).toEqual([]);
    });
});
