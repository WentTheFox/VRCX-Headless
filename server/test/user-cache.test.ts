import { beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryDb, memorySqliteService } from './helpers/memory-sqlite.ts';

vi.mock('../../vrcx-patched/src/services/sqlite.js', async () => ({
    default: (await import('./helpers/memory-sqlite.ts')).memorySqliteService
}));

memoryDb.exec(
    'CREATE TABLE IF NOT EXISTS public_user_cache (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at TEXT NOT NULL)'
);
/** The table, seen as `user_id -> [data, fetched_at]`. */
const rows = {
    get(id) {
        const statement = memoryDb.prepare('SELECT data, fetched_at FROM public_user_cache WHERE user_id = ?');
        statement.setReturnArrays(true);
        return statement.get(id);
    },
    set(id, [data, fetchedAt]) {
        memoryDb
            .prepare('INSERT OR REPLACE INTO public_user_cache (user_id, data, fetched_at) VALUES (?, ?, ?)')
            .run(id, data, fetchedAt);
    },
    clear() {
        memoryDb.exec('DELETE FROM public_user_cache');
    },
    get size() {
        return memoryDb.prepare('SELECT COUNT(*) AS n FROM public_user_cache').get().n;
    }
};

const mod = await import('../src/user-cache.ts');
const ID = 'usr_00000000-0000-0000-0000-000000000001';
const none = () => null;

describe('user-cache resolveUser', () => {
    beforeEach(() => {
        rows.clear();
        mod.resetUserCacheForTests();
    });

    it('prefers the in-memory cache and never fetches', async () => {
        const fetchUser = vi.fn();
        const user = await mod.resolveUser(ID, { getCachedUser: () => ({ id: ID }), fetchUser });
        expect(user.id).toBe(ID);
        expect(fetchUser).not.toHaveBeenCalled();
    });

    it('fetches from VRChat, persists the full object, then serves from the table', async () => {
        const fetchUser = vi.fn(async () => ({ id: ID, displayName: 'A', statusDescription: 'status', location: 'x' }));
        expect((await mod.resolveUser(ID, { getCachedUser: none, fetchUser })).displayName).toBe('A');
        expect(JSON.parse(rows.get(ID)[0] as string)).toEqual({
            id: ID,
            displayName: 'A',
            statusDescription: 'status',
            location: 'x'
        });
        const again = await mod.resolveUser(ID, { getCachedUser: none, fetchUser });
        expect(again.displayName).toBe('A');
        expect(fetchUser).toHaveBeenCalledTimes(1);
    });

    it('shares one request between concurrent lookups and remembers failures', async () => {
        const fetchUser = vi.fn(async () => {
            throw new Error('404');
        });
        const [a, b] = await Promise.all([
            mod.resolveUser(ID, { getCachedUser: none, fetchUser }),
            mod.resolveUser(ID, { getCachedUser: none, fetchUser })
        ]);
        expect([a, b]).toEqual([null, null]);
        await mod.resolveUser(ID, { getCachedUser: none, fetchUser });
        expect(fetchUser).toHaveBeenCalledTimes(1);
    });

    it('falls back to a stale row when VRChat fails', async () => {
        rows.set(ID, [JSON.stringify({ id: ID, displayName: 'Old' }), '2020-01-01T00:00:00.000Z']);
        const fetchUser = vi.fn(async () => {
            throw new Error('down');
        });
        expect((await mod.resolveUser(ID, { getCachedUser: none, fetchUser })).displayName).toBe('Old');
    });
});

describe('user-cache write side', () => {
    const OTHER = 'usr_00000000-0000-0000-0000-000000000002';
    const get = (path, extra = {}) => ({ url: `https://api.vrchat.cloud/api/1/${path}`, method: 'GET', ...extra });

    beforeEach(() => {
        rows.clear();
        mod.resetUserCacheForTests();
    });

    it('extracts users from user, friends-list and search responses only', () => {
        const user = JSON.stringify({ id: ID, displayName: 'A' });
        expect(mod.extractUsers(get(`users/${ID}`), 200, user)).toHaveLength(1);
        expect(mod.extractUsers(get(`users/${ID}?x=1`), 200, user)).toHaveLength(1);
        expect(
            mod.extractUsers(get('auth/user/friends?n=50'), 200, JSON.stringify([{ id: ID }, { id: OTHER }]))
        ).toHaveLength(2);
        expect(mod.extractUsers(get('users?search=a'), 200, JSON.stringify([{ id: ID }]))).toHaveLength(1);
        // not users, wrong status/method, or an id that doesn't match the path
        expect(mod.extractUsers(get('auth/user'), 200, user)).toEqual([]);
        expect(mod.extractUsers(get(`users/${ID}/feedback`), 200, user)).toEqual([]);
        expect(mod.extractUsers(get(`users/${OTHER}`), 200, user)).toEqual([]);
        expect(mod.extractUsers(get(`users/${ID}`), 404, user)).toEqual([]);
        expect(mod.extractUsers(get(`users/${ID}`, { method: 'PUT' }), 200, user)).toEqual([]);
        expect(mod.extractUsers(get(`users/${ID}`), 200, 'not json')).toEqual([]);
    });

    it('merges a partial friends-list entry over a stored full user', async () => {
        await mod.writeUser({ id: ID, displayName: 'A', bio: 'hello' });
        await mod.writeUsers([
            { id: ID, displayName: 'B' },
            { id: OTHER, displayName: 'C' }
        ]);
        expect(JSON.parse(rows.get(ID)[0] as string)).toEqual({ id: ID, displayName: 'B', bio: 'hello' });
        expect(JSON.parse(rows.get(OTHER)[0] as string).displayName).toBe('C');
    });

    // Every SQLite call is synchronous: one committed upsert per user, with no
    // yield, held the event loop for about a second per friends-list burst.
    it('writes a large response in a few statements, yielding between chunks', async () => {
        const users = Array.from({ length: mod.WRITE_CHUNK * 2 + 50 }, (_, i) => ({
            id: `usr_00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
            displayName: `U${i}`
        }));
        await mod.writeUser({ id: users[5].id, displayName: 'Old', bio: 'kept' });
        memorySqliteService.executeNonQuery.mockClear();
        let turns = 0;
        let probing = true;
        const probe = () => {
            if (probing) {
                turns += 1;
                setImmediate(probe);
            }
        };
        setImmediate(probe);

        await mod.writeUsers(users);

        probing = false;
        const chunks = Math.ceil(users.length / mod.WRITE_CHUNK);
        expect(memorySqliteService.executeNonQuery).toHaveBeenCalledTimes(chunks);
        expect(turns).toBeGreaterThanOrEqual(chunks - 1);
        expect(rows.size).toBe(users.length);
        expect(JSON.parse(rows.get(users[5].id)[0] as string)).toEqual({
            id: users[5].id,
            displayName: 'U5',
            bio: 'kept'
        });
    });

    it('merges a user listed twice in one response in order', async () => {
        await mod.writeUsers([
            { id: ID, displayName: 'A', bio: 'first' },
            { id: ID, displayName: 'B' }
        ]);
        expect(JSON.parse(rows.get(ID)[0] as string)).toEqual({ id: ID, displayName: 'B', bio: 'first' });
    });

    it('ignores objects without a valid user id', async () => {
        await mod.writeUsers([{ id: 'grp_x' }, { displayName: 'no id' }, null]);
        expect(rows.size).toBe(0);
    });

    it('serves stored users to clients only while fresh', async () => {
        expect(await mod.getStoredUser(ID)).toBeNull();
        await mod.writeUser({ id: ID, displayName: 'A' });
        expect((await mod.getStoredUser(ID)).user.displayName).toBe('A');
        rows.set(ID, [JSON.stringify({ id: ID }), '2020-01-01T00:00:00.000Z']);
        expect(await mod.getStoredUser(ID)).toBeNull();
        expect(await mod.getStoredUser('../etc')).toBeNull();
    });
});
