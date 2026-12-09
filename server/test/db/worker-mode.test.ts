/**
 * The long-running commands open the database on the writer worker. Upstream's
 * facade runs unchanged through it, and closing the handle writes everything
 * still queued first: nothing replaces the time-slicer's flush on the way out.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDatabase } from '../../src/db/database.ts';
import { ShutdownError } from '../../src/db/gateway.ts';
import { resetFence, setFence } from '../../src/db/fence.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

let dir: string;
let databasePath: string;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-worker-mode-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
});

afterEach(() => {
    resetFence();
    rmSync(dir, { recursive: true, force: true });
});

async function countRows(table: string): Promise<number> {
    const reopened = await openDatabase({ databasePath, create: false });
    try {
        return Number(reopened.sqlite.Execute(`SELECT COUNT(*) FROM ${table}`)[0][0]);
    } finally {
        await reopened.close();
    }
}

describe('openDatabase on the writer worker', () => {
    it('runs migrations, initUserTables, a feed write and a read through the facade', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        try {
            await migrate(handle, { userId: USER_ID });
            const prefix = handle.dbVars.userPrefix;
            expect(prefix).not.toBe('');
            await handle.database.addOnlineOfflineToDatabase({
                created_at: '2026-12-01T00:00:00.000Z',
                type: 'Online',
                userId: 'usr_friend',
                displayName: 'Friend',
                location: 'wrld_x:1',
                worldName: 'World',
                time: 0,
                groupName: ''
            });
            const rows = await handle.sql.Execute(`SELECT display_name FROM ${prefix}_feed_online_offline`);
            expect(rows).toEqual([['Friend']]);
            expect(await handle.configRepository.getString('VRCX_databaseVersion', '')).not.toBe('');
        } finally {
            await handle.close();
        }
    });

    it('writes everything queued before close resolves', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE queued (v INTEGER)');
        // Not awaited, as upstream's fire-and-forget writes are not.
        for (let i = 0; i < 200; i += 1) {
            void handle.sql.ExecuteNonQuery('INSERT INTO queued (v) VALUES (@v)', { '@v': i });
        }
        await handle.close();
        expect(await countRows('queued')).toBe(200);
    });

    it('refuses statements once closing has begun', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        const closing = handle.close();
        await expect(handle.sql.Execute('SELECT 1')).rejects.toBeInstanceOf(ShutdownError);
        await closing;
    });

    it('does not wait for queued statements once the database is fenced', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE fenced (v INTEGER)');
        setFence();
        const writes = Array.from({ length: 20 }, (_, i) =>
            Promise.resolve(handle.sql.ExecuteNonQuery('INSERT INTO fenced (v) VALUES (@v)', { '@v': i })).then(
                () => 'ran',
                () => 'failed'
            )
        );
        await handle.close();
        expect(new Set(await Promise.all(writes))).toEqual(new Set(['failed']));
        resetFence();
        expect(await countRows('fenced')).toBe(0);
    });
});
