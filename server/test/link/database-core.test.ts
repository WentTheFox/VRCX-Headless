/**
 * `client-web/shims/database-core.ts`: each method does what the database
 * manifest says a client may do with it. An `event` write sends nothing and
 * resolves to its empty value; by-argument methods follow the manifest's
 * rule; `server` methods reject; lookups and the client's own row-returning
 * writes are reported to the row router.
 */
import { describe, expect, it, vi } from 'vitest';

import { createDatabaseShim } from '../../../client-web/shims/database-core.ts';
import { withServerWrittenNotifications } from '../../../client-web/shims/notification-write-scope.ts';
import { DB_MANIFEST } from '../../../shared/protocol/db-manifest.ts';

/** The filter arrays the two tables' stores hold, which their loaders pass. */
const FEED_FILTER: string[] = [];
const GAME_LOG_FILTER: string[] = [];
const isTableFilter = (group: string, filter: unknown) => filter === (group === 'feed' ? FEED_FILTER : GAME_LOG_FILTER);

function setup(reply: (method: string, args: unknown[]) => unknown = () => 'reply') {
    const rpcCall = vi.fn(async (_target: 'db', method: string, args: unknown[]) => reply(method, args));
    const router = {
        lookupStarted: vi.fn(),
        lookupSettled: vi.fn(),
        ownWriteStarted: vi.fn(),
        ownWriteSettled: vi.fn(),
        noteDropped: vi.fn()
    };
    const overrides = { setMaxTableSize: vi.fn() };
    const database = createDatabaseShim({ rpcCall, router, isTableFilter, overrides });
    return { database, rpcCall, router, overrides };
}

describe('database shim', () => {
    it('answers every event method with a promise of its empty value, and sends nothing', async () => {
        const { database, rpcCall } = setup();
        const events = Object.entries(DB_MANIFEST).filter(([, entry]) => entry.class === 'event');
        expect(events.length).toBeGreaterThan(5);
        for (const [method] of events) {
            const result = database[method]({ userId: 'usr_a' });
            expect(result, method).toBeInstanceOf(Promise);
            expect(await result, method).toEqual(DB_MANIFEST[method].empty === 'emptyArray' ? [] : undefined);
        }
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('notes a dropped feed write for the router, so its pushed row can be matched', async () => {
        const { database, router } = setup();
        await database.addBioToDatabase({ userId: 'usr_a', bio: 'x' });
        await database.setUserProfile({ id: 'usr_a' });
        expect(router.noteDropped).toHaveBeenCalledTimes(1);
        expect(router.noteDropped).toHaveBeenCalledWith('feed.bio', { userId: 'usr_a', bio: 'x' });
    });

    it('sends read, user and maintenance calls', async () => {
        const { database, rpcCall } = setup();
        expect(await database.getUserMemo('usr_a')).toBe('reply');
        expect(await database.setUserMemo({ userId: 'usr_a' })).toBe('reply');
        expect(await database.vacuum()).toBe('reply');
        expect(rpcCall.mock.calls.map(([, method]) => method)).toEqual(['getUserMemo', 'setUserMemo', 'vacuum']);
    });

    it('applies the by-argument rules: drops derived entries, sends the client ones, refuses unknown ones', async () => {
        const { database, rpcCall } = setup();
        expect(await database.addFriendLogHistory({ type: 'Friend' })).toBeUndefined();
        expect(rpcCall).not.toHaveBeenCalled();
        expect(await database.addFriendLogHistory({ type: 'FriendRequest' })).toBe('reply');
        expect(rpcCall).toHaveBeenCalledTimes(1);
        await expect(database.addFriendLogHistory({ type: 'Invented' })).rejects.toThrow(/may not make this call/);
    });

    it('answers a notification the server already wrote without sending it', async () => {
        const { database, rpcCall } = setup();
        const pending = withServerWrittenNotifications(() => [
            database.addNotificationToDatabase({ type: 'invite' }),
            database.recordNotificationDelivery({ id: 'not_1' })
        ]);
        expect(await Promise.all(pending)).toEqual([undefined, undefined]);
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('rejects server methods with a clear error, sending nothing', async () => {
        const { database, rpcCall } = setup();
        await expect(database.begin()).rejects.toThrow('database.begin is run by the server only');
        await expect(database.fixNegativeGPS()).rejects.toThrow(/server only/);
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('answers the bulk game-log writer with an empty array, which its caller iterates, and sends nothing', async () => {
        const { database, rpcCall } = setup();
        expect(await database.addGamelogJoinLeaveBulk([{ type: 'OnPlayerLeft' }])).toEqual([]);
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('tells the router of a lookup and hands it the reply, or null when it fails', async () => {
        const rows = [{ rowId: 1, type: 'GPS' }];
        const { database, router } = setup(() => rows);
        expect(await database.lookupFeedDatabase(FEED_FILTER, [])).toBe(rows);
        expect(router.lookupStarted).toHaveBeenCalledWith('feed');
        expect(router.lookupSettled).toHaveBeenCalledWith('feed', rows);
        await database.searchGameLogDatabase('x', GAME_LOG_FILTER, [], 10);
        expect(router.lookupStarted).toHaveBeenLastCalledWith('gamelog');

        const failing = setup(() => {
            throw new Error('down');
        });
        await expect(failing.database.lookupGameLogDatabase(GAME_LOG_FILTER, [])).rejects.toThrow('down');
        expect(failing.router.lookupSettled).toHaveBeenCalledWith('gamelog', null);
    });

    it("leaves out lookups that are not the table's loader, with or without a row limit", async () => {
        const { database, router, rpcCall } = setup(() => []);
        // The dashboard's game-log widget: no limit, but its own filter.
        await database.lookupGameLogDatabase([], []);
        await database.lookupFeedDatabase(['GPS'], [], 20);
        await database.searchFeedDatabase('x', ['GPS'], [], 10);
        expect(rpcCall).toHaveBeenCalledTimes(3);
        expect(router.lookupStarted).not.toHaveBeenCalled();
        expect(router.lookupSettled).not.toHaveBeenCalled();
    });

    it('answers a game-log write empty, so upstream adds the row the server pushes rather than its own', async () => {
        const { database, router, rpcCall } = setup(() => ({ rowId: 7 }));
        expect(await database.addGamelogLocationToDatabase({ location: 'wrld_x:1' })).toBeUndefined();
        expect(await database.addGamelogEventToDatabase({ data: 'x' })).toBeUndefined();
        expect(router.ownWriteStarted).not.toHaveBeenCalled();
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('uses its overrides first, and answers no symbol property', () => {
        const { database, overrides } = setup();
        database.setMaxTableSize(100);
        expect(overrides.setMaxTableSize).toHaveBeenCalledWith(100);
        expect((database as any)[Symbol.iterator]).toBeUndefined();
    });
});
