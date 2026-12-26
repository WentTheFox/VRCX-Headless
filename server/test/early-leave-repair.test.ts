/** `server/src/early-leave-repair.ts`: the account's stays cut short by a false session close are lengthened, once. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensureDeviceTables } from '../src/device/tables.ts';
import { repairEarlyLeaves } from '../src/early-leave-repair.ts';

const ME = 'usr_me';

describe('repairEarlyLeaves', () => {
    let dir: string;
    let handle: any;
    let nextId = 0;

    const run = (query: string, args = {}) => handle.sql.ExecuteNonQuery(query, args);
    const visit = (location: string, createdAt: string, time: number) =>
        run('INSERT INTO gamelog_location (created_at, location, time) VALUES (@at, @location, @time)', {
            '@at': createdAt,
            '@location': location,
            '@time': time
        });
    const left = async (location: string, createdAt: string, userId: string, time: number) => {
        // The join that goes with it, as every real stay has.
        await run(
            'INSERT INTO gamelog_join_leave (id, created_at, type, display_name, location, user_id, time) ' +
                "VALUES (@id, @at, 'OnPlayerJoined', @user, @location, @user, 0)",
            {
                '@id': ++nextId,
                '@at': new Date(Date.parse(createdAt) - time).toJSON(),
                '@location': location,
                '@user': userId
            }
        );
        const id = ++nextId;
        await run(
            'INSERT INTO gamelog_join_leave (id, created_at, type, display_name, location, user_id, time) ' +
                "VALUES (@id, @at, 'OnPlayerLeft', @user, @location, @user, @time)",
            { '@id': id, '@at': createdAt, '@location': location, '@user': userId, '@time': time }
        );
        return id;
    };
    const row = async (id: number) =>
        (await handle.sql.Execute('SELECT created_at, time FROM gamelog_join_leave WHERE id = @id', { '@id': id }))[0];

    beforeAll(async () => {
        const { openDatabase, migrate } = await import('../src/db/database.ts');
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-early-leave-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await migrate(handle, { userId: 'usr_00000000-0000-0000-0000-000000000000' });
        await ensureDeviceTables(handle.sql);
    });

    afterAll(async () => {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('moves only the cut stays to their location’s end, and only once', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', ME);
        await visit('wrld_cut:1', '2026-12-20T10:00:00.000Z', 3_600_000);
        const cut = await left('wrld_cut:1', '2026-12-20T10:06:00.500Z', ME, 350_500);
        const other = await left('wrld_cut:1', '2026-12-20T10:06:00.500Z', 'usr_other', 350_500);
        // Written by a log line: whole seconds.
        await visit('wrld_log:1', '2026-12-20T12:00:00.000Z', 3_600_000);
        const fromLog = await left('wrld_log:1', '2026-12-20T12:06:00.000Z', ME, 360_000);
        // Ended with its location.
        await visit('wrld_whole:1', '2026-12-20T14:00:00.000Z', 600_500);
        const whole = await left('wrld_whole:1', '2026-12-20T14:10:00.500Z', ME, 600_500);

        expect(await repairEarlyLeaves(handle)).toBe(1);

        expect(await row(cut)).toEqual(['2026-12-20T11:00:00.000Z', 3_590_000]);
        expect(await row(other)).toEqual(['2026-12-20T10:06:00.500Z', 350_500]);
        expect(await row(fromLog)).toEqual(['2026-12-20T12:06:00.000Z', 360_000]);
        expect(await row(whole)).toEqual(['2026-12-20T14:10:00.500Z', 600_500]);
        expect(await repairEarlyLeaves(handle)).toBe(0);
    });
});
