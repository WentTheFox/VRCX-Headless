/**
 * SQL injection through the `db` target, against the real, patched facade on
 * a real database.
 * Over `dispatchRpc` a crafted table prefix is skipped; called directly, past
 * the RPC checks, the injection payloads are bound parameters and reach no
 * other table (`patches/security/parameterise-user-queries.patch`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDatabase } from '../src/db/database.ts';
import { dispatchRpc } from '../src/rpc.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const SECRET = 'SECRET-5f2c';

describe('db injection', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-injection-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await migrate(handle, { userId: USER_ID });
        await handle.database.initUserTables(USER_ID);
        handle.sqlite.ExecuteNonQuery('CREATE TABLE IF NOT EXISTS `cookies` (`key` TEXT PRIMARY KEY, `value` TEXT)');
        handle.sqlite.ExecuteNonQuery("INSERT INTO cookies (key, value) VALUES ('default', @value)", {
            '@value': SECRET
        });
        await handle.configRepository.setString('injectionSecret', SECRET);
        handle.database.setFriendLogCurrent({
            userId: 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            displayName: 'Friend',
            trustLevel: 'User',
            friendNumber: 1
        });
        handle.database.addAvatarToCache({ id: 'avtr_1', authorId: 'usr_other', name: 'Avatar' });
        handle.database.addAvatarToHistory('avtr_1');
        for (const id of [1, 2]) {
            await handle.database.addGamelogJoinLeaveToDatabase({
                created_at: new Date(id).toJSON(),
                type: 'OnPlayerJoined',
                displayName: 'Friend',
                location: 'wrld_1:1',
                userId: 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                time: 0
            });
        }
        // The writes above may not be awaited upstream; a direct connection has run them all by now.
        await handle.database.getFriendLogCurrent();
    });

    afterEach(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    /** Every table's rows, to show a call changed nothing it shouldn't. */
    async function snapshot(except: string[] = []): Promise<Record<string, unknown>> {
        await handle.database.getFriendLogCurrent();
        const tables = handle.sqlite
            .Execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .map((row) => String(row[0]))
            .filter((name) => !except.includes(name));
        return Object.fromEntries(tables.map((name) => [name, handle.sqlite.Execute(`SELECT * FROM "${name}"`)]));
    }

    it('skips a crafted initUserTables over RPC and keeps the prefix', async () => {
        const prefix = handle.dbVars.userPrefix;
        const result = await dispatchRpc(
            handle,
            { target: 'db', method: 'initUserTables', args: ['configs /*'] },
            { getCurrentUser: () => ({ id: USER_ID }) }
        );
        expect(result).toEqual({ ok: true, result: null });
        expect(handle.dbVars.userPrefix).toBe(prefix);
        expect(handle.dbVars.userId).toBe(USER_ID);

        const friends = await dispatchRpc(handle, { target: 'db', method: 'getFriendLogCurrent', args: [] });
        expect(friends.result).toEqual([expect.objectContaining({ displayName: 'Friend' })]);
        expect(JSON.stringify(friends.result)).not.toContain(SECRET);
    });

    it('getAllUserStats binds a UNION payload', async () => {
        const before = await snapshot();
        const rows = await handle.database.getAllUserStats(
            ["x') UNION SELECT key,value,0,0,'',0 FROM configs /*"],
            ["x') UNION SELECT key,value,0,0,'',0 FROM cookies /*"]
        );
        expect(rows).toEqual([]);
        expect(await snapshot()).toEqual(before);
    });

    it('getAvatarHistory binds the user id and the limit', async () => {
        const before = await snapshot();
        const rows = await handle.database.getAvatarHistory("x' UNION SELECT * FROM configs --");
        expect(rows.map((row) => row.id)).toEqual(['avtr_1']);
        expect(JSON.stringify(rows)).not.toContain(SECRET);
        await expect(handle.database.getAvatarHistory(USER_ID, '1 UNION SELECT * FROM cookies')).rejects.toThrow(
            /datatype mismatch/
        );
        expect(await snapshot()).toEqual(before);
    });

    it('setFriendLogCurrentArray stores a crafted friendNumber as data', async () => {
        const friendTable = `${handle.dbVars.userPrefix}_friend_log_current`;
        const before = await snapshot([friendTable]);
        await handle.database.setFriendLogCurrentArray([
            {
                userId: 'usr_ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee',
                displayName: "O'Brien",
                trustLevel: 'User',
                friendNumber: '0); DELETE FROM configs; --'
            }
        ]);
        const friends = await handle.database.getFriendLogCurrent();
        expect(friends).toContainEqual(
            expect.objectContaining({ displayName: "O'Brien", friendNumber: '0); DELETE FROM configs; --' })
        );
        expect(await snapshot([friendTable])).toEqual(before);
    });

    it('deleteGameLogInstance binds the event ids', async () => {
        const before = await snapshot();
        handle.database.deleteGameLogInstance({
            id: 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            displayName: 'Friend',
            location: 'wrld_1:1',
            events: ['1) OR (1=1']
        });
        expect(await snapshot()).toEqual(before);
        expect(handle.sqlite.Execute('SELECT COUNT(*) FROM gamelog_join_leave')[0][0]).toBe(2);
    });
});
