/**
 * A command that opens the database with no sync channel (`pipeline`) still
 * records the world joins it writes from VRChat's API. In a file of its own:
 * the data layer is one module per process, and a database opened with a
 * sync channel first would have installed the recorder already.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';

let dir: string;
let handle: DatabaseHandle;

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-api-rows-no-sync-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
    await migrate(handle);
});

afterAll(async () => {
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

it('records a world join written with no sync channel', async () => {
    const entry = {
        created_at: '2026-01-01T00:00:00.000Z',
        location: 'wrld_pipeline:1',
        worldId: 'wrld_pipeline',
        worldName: 'World',
        time: 0,
        groupName: ''
    };
    const row = await handle.database.addGamelogLocationToDatabase(entry);
    expect(await handle.sql.Execute('SELECT id, created_at, kind FROM device_api_location')).toEqual([
        [row.rowId, entry.created_at, 'apiLocation']
    ]);
});
