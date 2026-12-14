import { beforeEach, describe, expect, test, vi } from 'vitest';

// The methods patched by security/parameterise-user-queries: no argument
// value may appear in the SQL text, every one must be bound.

const mocks = vi.hoisted(() => ({
    execute: vi.fn(),
    executeNonQuery: vi.fn()
}));

vi.mock('../../sqlite.js', () => ({
    default: {
        execute: mocks.execute,
        executeNonQuery: mocks.executeNonQuery
    }
}));
vi.mock('../index.js', () => ({
    dbVars: {
        maxTableSize: 500,
        userPrefix: 'usr_prefix'
    }
}));

import { avatarFavorites } from '../avatarFavorites.js';
import { friendLogCurrent } from '../friendLogCurrent.js';
import { gameLog } from '../gameLog.js';
import { notifications } from '../notifications.js';

const PAYLOAD = "x' OR 1=1 --";

function expectBound(sql, args, values) {
    for (const value of values) {
        expect(sql).not.toContain(String(value));
        expect(Object.values(args)).toContain(value);
    }
}

describe('parameterise-user-queries', () => {
    beforeEach(() => {
        mocks.execute.mockReset();
        mocks.executeNonQuery.mockReset();
    });

    test('getAvatarHistory binds the user id and the limit', async () => {
        await avatarFavorites.getAvatarHistory(PAYLOAD, 4321);
        const [, sql, args] = mocks.execute.mock.calls[0];
        expect(sql).toContain('author_id != @currentUserId');
        expect(sql).toContain('LIMIT @limit');
        expectBound(sql, args, [PAYLOAD, 4321]);
    });

    test('getAvatarHistory keeps its default limit', async () => {
        await avatarFavorites.getAvatarHistory('usr_a');
        expect(mocks.execute.mock.calls[0][2]['@limit']).toBe(100);
    });

    /** The INSERT statements, without the transaction around them. */
    const inserts = () => mocks.executeNonQuery.mock.calls.filter(([sql]) => sql.startsWith('INSERT'));

    test('setFriendLogCurrentArray binds every field', async () => {
        await friendLogCurrent.setFriendLogCurrentArray([
            { userId: 'usr_1', displayName: "O'Brien", trustLevel: 'Trusted User', friendNumber: 7 },
            { userId: 42, displayName: null, trustLevel: undefined, friendNumber: '0); DROP TABLE x; --' }
        ]);
        expect(inserts()).toHaveLength(1);
        const [sql, args] = inserts()[0];
        expect(sql).toContain('VALUES (@u0, @d0, @t0, @n0), (@u1, @d1, @t1, @n1)');
        expectBound(sql, args, ['usr_1', "O'Brien", 'Trusted User', '0); DROP TABLE x; --']);
        expect(args['@n0']).toBe(7);
        expect(args['@u1']).toBe('');
        expect(args['@d1']).toBe('');
        expect(args['@t1']).toBe('');
    });

    test('setFriendLogCurrentArray writes 600 rows in three statements, in one transaction', async () => {
        const rows = Array.from({ length: 600 }, (_, i) => ({
            userId: `usr_${i}`,
            displayName: `Friend ${i}`,
            trustLevel: 'User',
            friendNumber: i
        }));
        await friendLogCurrent.setFriendLogCurrentArray(rows);
        const statements = mocks.executeNonQuery.mock.calls.map(([sql]) => sql.split(' ')[0]);
        expect(statements).toEqual(['BEGIN', 'INSERT', 'INSERT', 'INSERT', 'COMMIT']);
        const counts = inserts().map(([, args]) => Object.keys(args).length / 4);
        expect(counts).toEqual([250, 250, 100]);
        expect(inserts()[2][1]['@u99']).toBe('usr_599');
    });

    // Upstream's single INSERT wrote every row or none; a chunk that fails must not leave half a friend list.
    test('setFriendLogCurrentArray rolls back every chunk when one fails', async () => {
        const rows = Array.from({ length: 300 }, (_, i) => ({
            userId: `usr_${i}`,
            displayName: `Friend ${i}`,
            trustLevel: 'User',
            friendNumber: i
        }));
        mocks.executeNonQuery.mockImplementation(async (sql) => {
            if (sql.startsWith('INSERT') && inserts().length === 2) {
                throw new Error('disk I/O error');
            }
        });
        await expect(friendLogCurrent.setFriendLogCurrentArray(rows)).rejects.toThrow('disk I/O error');
        const statements = mocks.executeNonQuery.mock.calls.map(([sql]) => sql.split(' ')[0]);
        expect(statements).toEqual(['BEGIN', 'INSERT', 'INSERT', 'ROLLBACK']);
    });

    test('setFriendLogCurrentArray does nothing for an empty list', async () => {
        await friendLogCurrent.setFriendLogCurrentArray([]);
        expect(mocks.executeNonQuery).not.toHaveBeenCalled();
    });

    test('getAllUserStats binds both lists', async () => {
        await gameLog.getAllUserStats(["x') UNION SELECT key FROM configs /*", 'usr_2'], ["O'Brien"]);
        const [, sql, args] = mocks.execute.mock.calls[0];
        expect(sql).toContain('g.user_id IN (@id0, @id1)');
        expect(sql).toContain('g.display_name IN (@name0)');
        expectBound(sql, args, ["x') UNION SELECT key FROM configs /*", 'usr_2', "O'Brien"]);
    });

    test('getAllUserStats with only display names', async () => {
        await gameLog.getAllUserStats([], ['Name']);
        const [, sql] = mocks.execute.mock.calls[0];
        expect(sql).not.toContain('g.user_id IN');
        expect(sql).toContain('g.display_name IN (@name0)');
    });

    test('deleteGameLogInstance binds the event ids', () => {
        gameLog.deleteGameLogInstance({
            id: 'usr_1',
            displayName: 'Name',
            location: 'wrld_1:1',
            events: [5, '1) OR (1=1']
        });
        const [sql, args] = mocks.executeNonQuery.mock.calls[0];
        expect(sql).toContain('id in (@e0, @e1)');
        expectBound(sql, args, ['1) OR (1=1']);
        expect(args['@e0']).toBe(5);
        expect(args['@location']).toBe('wrld_1:1');
    });

    test('lookupNotificationDatabase binds maxEntries', async () => {
        await notifications.lookupNotificationDatabase('', [], [], '1; DROP TABLE x');
        const [, sql, args] = mocks.execute.mock.calls[0];
        expect(sql).toContain('LIMIT @maxEntries');
        expectBound(sql, args, ['1; DROP TABLE x']);
    });
});
