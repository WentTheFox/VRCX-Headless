/**
 * See server/src/feed-dedup.ts's own doc comment for the full "why": both
 * the server's own pipeline processing and every client's RPC-relayed
 * write call the exact same `database.addXToDatabase` method, and for
 * GPS/status/avatar/bio (unlike online/offline) that method is also
 * reachable from genuine direct client actions, so it can't be blocked
 * client-side the way `pipelineOnlyWrites` blocks online/offline. This
 * dedups by content at the actual write instead.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase } from '../src/db/database.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';

const TEST_USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

describe('feed write deduplication', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-feed-dedup-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await migrate(handle, { userId: TEST_USER_ID });
    });

    afterAll(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    /** Scoped to one `location`, so earlier tests' rows never bleed in. */
    function gpsRowCount(location) {
        return handle.sqlite.Execute(
            `SELECT COUNT(*) FROM ${handle.dbVars.userPrefix}_feed_gps WHERE user_id = @user_id AND location = @location`,
            { '@user_id': TEST_USER_ID, '@location': location }
        )[0][0];
    }

    it('collapses two writes with the same content a moment apart into one row', async () => {
        const entry = {
            created_at: '2026-08-18T04:00:00.000Z',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_a:1~private(usr_test)',
            previousLocation: 'wrld_b:1~private(usr_test)',
            worldName: 'World A',
            groupName: '',
            time: 0
        };
        await handle.database.addGPSToDatabase(entry);
        await handle.database.addGPSToDatabase({
            ...entry,
            created_at: '2026-08-18T04:00:00.850Z' // 850ms later, same event relayed twice
        });

        expect(gpsRowCount('wrld_a:1~private(usr_test)')).toBe(1);
    });

    it('does not dedup genuinely different content for the same user', async () => {
        const entry = {
            created_at: '2026-08-18T05:00:00.000Z',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_c:1~private(usr_test)',
            previousLocation: 'wrld_x:1~private(usr_test)',
            worldName: 'World C',
            groupName: '',
            time: 0
        };
        await handle.database.addGPSToDatabase(entry);
        await handle.database.addGPSToDatabase({
            ...entry,
            created_at: '2026-08-18T05:00:01.000Z',
            location: 'wrld_d:1~private(usr_test)' // a real, different second trip
        });

        expect(gpsRowCount('wrld_c:1~private(usr_test)')).toBe(1);
        expect(gpsRowCount('wrld_d:1~private(usr_test)')).toBe(1);
    });

    it('does not dedup the same content far apart in time', async () => {
        const entry = {
            created_at: '2026-08-18T06:00:00.000Z',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_e:1~private(usr_test)',
            previousLocation: 'wrld_f:1~private(usr_test)',
            worldName: 'World E',
            groupName: '',
            time: 0
        };
        await handle.database.addGPSToDatabase(entry);
        await handle.database.addGPSToDatabase({
            ...entry,
            created_at: '2026-08-18T06:05:00.000Z' // 5 minutes later -- a real repeat trip
        });

        expect(gpsRowCount('wrld_e:1~private(usr_test)')).toBe(2);
    });

    // The duplicate check used to be a SELECT that no index could serve, so it
    // read the whole feed table before every write (seconds per burst on a
    // large database). It is answered from memory now; no read may reach SQLite.
    it('answers the duplicate check without reading the table', async () => {
        const reads = vi.spyOn(handle.sqlite, 'Execute');
        const readsJson = vi.spyOn(handle.sqlite, 'ExecuteJson');
        const entry = {
            created_at: '2026-08-18T07:00:00.000Z',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_g:1~private(usr_test)',
            previousLocation: null,
            worldName: 'World G',
            groupName: '',
            time: 0
        };
        try {
            await handle.database.addGPSToDatabase(entry);
            await handle.database.addGPSToDatabase({ ...entry, created_at: '2026-08-18T07:00:00.400Z' });
            expect(reads).not.toHaveBeenCalled();
            expect(readsJson).not.toHaveBeenCalled();
        } finally {
            reads.mockRestore();
            readsJson.mockRestore();
        }
        expect(gpsRowCount('wrld_g:1~private(usr_test)')).toBe(1);
    });

    it('collapses a duplicate that arrives while the first write is in flight, and returns its row', async () => {
        const entry = {
            created_at: '2026-08-18T08:00:00.000Z',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_h:1~private(usr_test)',
            previousLocation: undefined,
            worldName: 'World H',
            groupName: '',
            time: 0
        };
        const [first, second] = await Promise.all([
            handle.database.addGPSToDatabase(entry),
            // From a client over RPC: `undefined` arrives as `null`.
            handle.database.addGPSToDatabase({
                ...entry,
                previousLocation: null,
                created_at: '2026-08-18T08:00:01.000Z'
            })
        ]);

        expect(gpsRowCount('wrld_h:1~private(usr_test)')).toBe(1);
        expect(first.rowId).toBeGreaterThan(0);
        expect(second.rowId).toBe(first.rowId);
    });

    // A client stamps its own created_at. Its clock can be off, or it can handle
    // a relayed frame late (a device resumed from sleep); either way its copy of
    // the event is the server's row, not a second one.
    describe('a client reporting an event the server already wrote', () => {
        const gps = (location, created_at) => ({
            created_at,
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location,
            previousLocation: 'wrld_prev:1~private(usr_test)',
            worldName: 'World',
            groupName: '',
            time: 0
        });
        const asClient = (id, fn) => runAsRpcClient(id, fn);

        it.each([
            ['45 s ahead', '2026-08-19T04:00:45.000Z'],
            ['45 s behind', '2026-08-19T03:59:15.000Z'],
            ['20 min late', '2026-08-19T04:20:00.000Z']
        ])('collapses onto the server row when the client is %s', async (label, clientTime) => {
            const location = `wrld_skew_${label.replaceAll(' ', '_')}:1~private(usr_test)`;
            const server = await handle.database.addGPSToDatabase(gps(location, '2026-08-19T04:00:00.000Z'));
            const client = await asClient('clientAAAA1', () =>
                handle.database.addGPSToDatabase(gps(location, clientTime))
            );

            expect(gpsRowCount(location)).toBe(1);
            expect((client as any).rowId).toBe(server.rowId);
        });

        it('collapses onto the server row for every client, once each', async () => {
            const location = 'wrld_two_clients:1~private(usr_test)';
            await handle.database.addGPSToDatabase(gps(location, '2026-08-19T05:00:00.000Z'));
            await asClient('clientAAAA1', () =>
                handle.database.addGPSToDatabase(gps(location, '2026-08-19T05:01:00.000Z'))
            );
            await asClient('clientBBBB2', () =>
                handle.database.addGPSToDatabase(gps(location, '2026-08-19T04:59:00.000Z'))
            );

            expect(gpsRowCount(location)).toBe(1);
        });

        it('still collapses a client running the same flow twice for one event', async () => {
            const location = 'wrld_client_twice:1~private(usr_test)';
            await handle.database.addGPSToDatabase(gps(location, '2026-08-19T06:00:00.000Z'));
            await asClient('clientAAAA1', async () => {
                await handle.database.addGPSToDatabase(gps(location, '2026-08-19T06:00:45.000Z'));
                await handle.database.addGPSToDatabase(gps(location, '2026-08-19T06:00:45.500Z'));
            });
            // A real repeat of the trip the server records later is matched by
            // this client's next report, not swallowed by the first one.
            await handle.database.addGPSToDatabase(gps(location, '2026-08-19T06:05:00.000Z'));
            await asClient('clientAAAA1', () =>
                handle.database.addGPSToDatabase(gps(location, '2026-08-19T06:05:45.000Z'))
            );

            expect(gpsRowCount(location)).toBe(2);
        });

        it('gives a late client one row per real repeat, matched in order', async () => {
            const location = 'wrld_late_repeats:1~private(usr_test)';
            const first = await handle.database.addGPSToDatabase(gps(location, '2026-08-19T07:00:00.000Z'));
            const second = await handle.database.addGPSToDatabase(gps(location, '2026-08-19T07:05:00.000Z'));
            const [a, b] = (await asClient('clientAAAA1', async () => [
                await handle.database.addGPSToDatabase(gps(location, '2026-08-19T07:30:00.000Z')),
                await handle.database.addGPSToDatabase(gps(location, '2026-08-19T07:35:00.000Z'))
            ])) as any[];

            expect(gpsRowCount(location)).toBe(2);
            expect([a.rowId, b.rowId]).toEqual([first.rowId, second.rowId]);
        });

        it('collapses the online/offline row of a client whose clock is off', async () => {
            const entry = (created_at) => ({
                created_at,
                userId: 'usr_skew-offline',
                displayName: 'SkewFriend',
                type: 'Offline',
                location: 'offline',
                worldName: '',
                time: 1000,
                groupName: ''
            });
            await handle.database.addOnlineOfflineToDatabase(entry('2026-08-19T08:00:00.000Z'));
            await asClient('clientAAAA1', () =>
                handle.database.addOnlineOfflineToDatabase(entry('2026-08-19T08:00:45.000Z'))
            );

            const rows = handle.sqlite.Execute(
                `SELECT COUNT(*) FROM ${handle.dbVars.userPrefix}_feed_online_offline WHERE user_id = 'usr_skew-offline'`
            );
            expect(rows[0][0]).toBe(1);
        });
    });

    describe('status changes', () => {
        const status = (userId, created_at, statusDescription, previousStatusDescription) => ({
            created_at,
            userId,
            displayName: 'StatusFriend',
            status: 'active',
            statusDescription,
            previousStatus: 'active',
            previousStatusDescription
        });
        const statusRows = (userId) =>
            handle.sqlite.Execute(
                `SELECT status_description FROM ${handle.dbVars.userPrefix}_feed_status WHERE user_id = @user_id ORDER BY id`,
                { '@user_id': userId }
            );

        it('keeps two description-only changes a moment apart', async () => {
            const userId = 'usr_status-text-twice';
            await handle.database.addStatusToDatabase(status(userId, '2026-08-20T04:00:00.000Z', 'first', 'zero'));
            await handle.database.addStatusToDatabase(status(userId, '2026-08-20T04:00:02.000Z', 'second', 'first'));

            expect(statusRows(userId)).toEqual([['first'], ['second']]);
        });

        it('collapses a client-fetched change onto the pipeline write of the same change', async () => {
            const userId = 'usr_status-fetched';
            const server = await handle.database.addStatusToDatabase(
                status(userId, '2026-08-20T05:00:00.000Z', 'busy now', 'free')
            );
            const client = await runAsRpcClient('clientAAAA1', () =>
                handle.database.addStatusToDatabase(status(userId, '2026-08-20T05:00:00.700Z', 'busy now', 'free'))
            );

            expect(statusRows(userId)).toEqual([['busy now']]);
            expect(client.rowId).toBe(server.rowId);
        });
    });

    it('treats a date it cannot parse as never matching, as the SQL did', async () => {
        const entry = {
            created_at: 'not a date',
            userId: TEST_USER_ID,
            displayName: 'DupeTest',
            location: 'wrld_i:1~private(usr_test)',
            previousLocation: 'wrld_j:1~private(usr_test)',
            worldName: 'World I',
            groupName: '',
            time: 0
        };
        await handle.database.addGPSToDatabase(entry);
        await handle.database.addGPSToDatabase({ ...entry, displayName: 'Other' });

        expect(gpsRowCount('wrld_i:1~private(usr_test)')).toBe(2);
    });
});

describe('friend log history write deduplication', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-friend-log-dedup-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await migrate(handle, { userId: TEST_USER_ID });
    });

    afterAll(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    async function friendLogRowCount(userId) {
        return handle.sqlite.Execute(
            `SELECT COUNT(*) FROM ${handle.dbVars.userPrefix}_friend_log_history WHERE user_id = @user_id`,
            { '@user_id': userId }
        )[0][0];
    }

    it('collapses the same friend-add event relayed to multiple clients into one row', async () => {
        const friendUserId = 'usr_dedup-friend-add';
        const entry = {
            created_at: '2026-09-06T04:00:00.000Z',
            type: 'Friend',
            userId: friendUserId,
            displayName: 'NewFriend',
            friendNumber: 42
        };
        await handle.database.addFriendLogHistory(entry);
        await handle.database.addFriendLogHistory({
            ...entry,
            created_at: '2026-09-06T04:00:00.600Z' // same event, relayed to a second client
        });

        expect(await friendLogRowCount(friendUserId)).toBe(1);
    });

    it('matches a value the two callers send as a number and as text', async () => {
        const friendUserId = 'usr_dedup-friend-number-type';
        const entry = {
            created_at: '2026-09-06T04:30:00.000Z',
            type: 'Friend',
            userId: friendUserId,
            displayName: 'TypedFriend',
            friendNumber: 44
        };
        await handle.database.addFriendLogHistory(entry);
        // SQLite's `IS` applied the column's affinity, so 44 and '44' matched
        // the same row; the in-memory key must not split them.
        await handle.database.addFriendLogHistory({
            ...entry,
            friendNumber: '44',
            created_at: '2026-09-06T04:30:00.200Z'
        });

        expect(await friendLogRowCount(friendUserId)).toBe(1);
    });

    it('collapses a client friend-add numbered one behind the server', async () => {
        const friendUserId = 'usr_dedup-friend-number-behind';
        const entry = {
            created_at: '2026-09-06T04:45:00.000Z',
            type: 'Friend',
            userId: friendUserId,
            displayName: 'CountedFriend',
            friendNumber: 45
        };
        await handle.database.addFriendLogHistory(entry);
        // The client missed an earlier friend-add, so its counter is a step behind.
        await runAsRpcClient('clientAAAA1', () =>
            handle.database.addFriendLogHistory({ ...entry, friendNumber: 44, created_at: '2026-09-06T04:45:00.300Z' })
        );

        expect(await friendLogRowCount(friendUserId)).toBe(1);
    });

    it('does not dedup genuinely different friend log events for the same user', async () => {
        const friendUserId = 'usr_dedup-friend-distinct';
        await handle.database.addFriendLogHistory({
            created_at: '2026-09-06T05:00:00.000Z',
            type: 'Friend',
            userId: friendUserId,
            displayName: 'DistinctFriend',
            friendNumber: 43
        });
        await handle.database.addFriendLogHistory({
            created_at: '2026-09-06T05:00:00.500Z',
            type: 'DisplayName',
            userId: friendUserId,
            displayName: 'RenamedFriend',
            previousDisplayName: 'DistinctFriend',
            friendNumber: 43
        });

        expect(await friendLogRowCount(friendUserId)).toBe(2);
    });

    it('does not dedup the same friend log event far apart in time', async () => {
        const friendUserId = 'usr_dedup-friend-farapart';
        const entry = {
            created_at: '2026-09-06T06:00:00.000Z',
            type: 'Unfriend',
            userId: friendUserId,
            displayName: 'ReaddedFriend'
        };
        await handle.database.addFriendLogHistory(entry);
        await handle.database.addFriendLogHistory({
            ...entry,
            created_at: '2026-09-06T06:05:00.000Z' // a genuine unfriend/refriend/unfriend cycle
        });

        expect(await friendLogRowCount(friendUserId)).toBe(2);
    });

    describe('groupChange notifications', () => {
        const count = async (message) => {
            return handle.sqlite.Execute(
                `SELECT COUNT(*) FROM ${handle.dbVars.userPrefix}_notifications WHERE message = @message`,
                { '@message': message }
            )[0][0];
        };
        const make = (id, created_at, message) => ({
            id,
            created_at,
            type: 'groupChange',
            senderUserId: 'grp_test',
            senderUsername: 'Test Group',
            message
        });

        it('collapses the same change synthesised with different random ids', async () => {
            await handle.database.addNotificationToDatabase(make('a1', '2026-08-18T06:00:00.000Z', 'Role X added'));
            await handle.database.addNotificationToDatabase(make('b2', '2026-08-18T06:00:00.600Z', 'Role X added'));
            expect(await count('Role X added')).toBe(1);
        });

        it('keeps a different change for the same group', async () => {
            await handle.database.addNotificationToDatabase(make('c3', '2026-08-18T06:00:00.000Z', 'Role Y added'));
            expect(await count('Role Y added')).toBe(1);
        });
    });
});
