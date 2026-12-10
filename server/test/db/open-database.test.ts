/**
 * `openDatabase` with each kind of connection: the same facade and handle,
 * with `window.SQLite` on this thread or in the writer worker.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Gateway } from '../../src/db/gateway.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

let dir: string;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-open-database-'));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase', () => {
    it('keeps a direct connection by default, with handle.sql as window.SQLite', async () => {
        const handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        try {
            expect(handle.sqlite).not.toBeNull();
            expect(handle.sql).toBe(globalThis.SQLite);
            expect(await handle.sql.Execute('SELECT 1')).toEqual([[1]]);
        } finally {
            await handle.close();
        }
        expect(handle.sqlite.isOpen).toBe(false);
    });

    it('runs upstream migrations and the facade through the writer worker', async () => {
        const databasePath = path.join(dir, 'VRCX.sqlite3');
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        try {
            expect(handle.sqlite).toBeNull();
            expect(handle.sql).toBeInstanceOf(Gateway);
            expect(globalThis.SQLite).toBe(handle.sql);
            const result = await migrate(handle, { userId: USER_ID });
            expect(result.toVersion).toBeGreaterThan(0);
            await handle.database.addGamelogLocationToDatabase({
                created_at: '2026-12-01T00:00:00.000Z',
                location: 'wrld_x:1',
                worldId: 'wrld_x',
                worldName: 'World',
                time: 0,
                groupName: ''
            });
            expect(await handle.sql.Execute('SELECT world_name FROM gamelog_location')).toEqual([['World']]);
        } finally {
            await handle.close();
        }
        // Everything written is on disk once close resolves.
        const reopened = await openDatabase({ databasePath, create: false });
        try {
            expect(reopened.sqlite.Execute('SELECT COUNT(*) FROM gamelog_location')).toEqual([[1]]);
        } finally {
            await reopened.close();
        }
    });
});
