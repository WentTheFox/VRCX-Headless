import { beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryDb, memorySqliteService } from './helpers/memory-sqlite.ts';

vi.mock('../../vrcx-patched/src/services/sqlite.js', async () => ({
    default: (await import('./helpers/memory-sqlite.ts')).memorySqliteService
}));

memoryDb.exec(`CREATE TABLE IF NOT EXISTS entity_cache (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    data TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id)
)`);
const key = (type, id) => `${type}:${id}`;
const split = (k) => k.split(':');
/** The table, seen as `"type:id" -> [data, fetched_at]`. */
const rows = {
    get(k) {
        const statement = memoryDb.prepare(
            'SELECT data, fetched_at FROM entity_cache WHERE entity_type = ? AND entity_id = ?'
        );
        statement.setReturnArrays(true);
        return statement.get(...split(k));
    },
    has(k) {
        return rows.get(k) !== undefined;
    },
    set(k, [data, fetchedAt]) {
        memoryDb
            .prepare(
                'INSERT OR REPLACE INTO entity_cache (entity_type, entity_id, data, fetched_at) VALUES (?, ?, ?, ?)'
            )
            .run(...split(k), data, fetchedAt);
    },
    clear() {
        memoryDb.exec('DELETE FROM entity_cache');
    },
    get size() {
        return memoryDb.prepare('SELECT COUNT(*) AS n FROM entity_cache').get().n;
    }
};

const mod = await import('../src/entity-cache.ts');
const WORLD = 'wrld_00000000-0000-0000-0000-000000000001';
const AVATAR = 'avtr_00000000-0000-0000-0000-000000000002';
const OTHER_WORLD = 'wrld_00000000-0000-0000-0000-000000000003';
const GROUP = 'grp_00000000-0000-0000-0000-000000000004';
const get = (path, extra = {}) => ({ url: `https://api.vrchat.cloud/api/1/${path}`, method: 'GET', ...extra });

describe('entity-cache write side', () => {
    beforeEach(() => {
        rows.clear();
        mod.resetEntityCacheForTests();
    });

    it('extracts worlds and avatars from single fetches, PUTs and collections', () => {
        const world = JSON.stringify({ id: WORLD, name: 'W' });
        const avatar = JSON.stringify({ id: AVATAR, name: 'A' });
        expect(mod.extractEntities(get(`worlds/${WORLD}`), 200, world)).toEqual({
            type: 'world',
            entities: [{ id: WORLD, name: 'W' }]
        });
        expect(mod.extractEntities(get(`avatars/${AVATAR}`), 200, avatar)).toEqual({
            type: 'avatar',
            entities: [{ id: AVATAR, name: 'A' }]
        });
        // a mutation returns the updated entity, which must replace the stored copy
        expect(mod.extractEntities(get(`worlds/${WORLD}`, { method: 'PUT' }), 200, world)).toEqual({
            type: 'world',
            entities: [{ id: WORLD, name: 'W' }]
        });
        expect(mod.extractEntities(get(`avatars/${AVATAR}`, { method: 'PUT' }), 200, avatar)).toEqual({
            type: 'avatar',
            entities: [{ id: AVATAR, name: 'A' }]
        });
        expect(mod.extractEntities(get('worlds?search=x'), 200, JSON.stringify([{ id: WORLD }]))).toEqual({
            type: 'world',
            entities: [{ id: WORLD }]
        });
        expect(mod.extractEntities(get('worlds/favorites?n=300'), 200, JSON.stringify([{ id: WORLD }]))).toEqual({
            type: 'world',
            entities: [{ id: WORLD }]
        });
        expect(mod.extractEntities(get('avatars?n=50'), 200, JSON.stringify([{ id: AVATAR }]))).toEqual({
            type: 'avatar',
            entities: [{ id: AVATAR }]
        });
        expect(mod.extractEntities(get('avatars/favorites?n=300'), 200, JSON.stringify([{ id: AVATAR }]))).toEqual({
            type: 'avatar',
            entities: [{ id: AVATAR }]
        });
        // not entities, wrong status/method, an id that doesn't match the path, or unparseable JSON
        expect(mod.extractEntities(get('users/usr_1'), 200, world)).toBeNull();
        expect(mod.extractEntities(get(`worlds/${WORLD}/rating`), 200, JSON.stringify({ value: 1 }))).toBeNull();
        expect(mod.extractEntities(get(`avatars/${AVATAR}/gallery`), 200, JSON.stringify([]))).toBeNull();
        expect(mod.extractEntities(get(`worlds/${OTHER_WORLD}`), 200, world)).toBeNull();
        expect(mod.extractEntities(get(`worlds/${WORLD}`), 404, world)).toBeNull();
        expect(mod.extractEntities(get(`worlds/${WORLD}`, { method: 'DELETE' }), 200, world)).toBeNull();
        expect(mod.extractEntities(get(`worlds/${WORLD}`), 200, 'not json')).toBeNull();
    });

    it('extracts groups from single fetches, PUTs and the search list, not memberships', () => {
        const group = JSON.stringify({ id: GROUP, name: 'G' });
        expect(mod.extractEntities(get(`groups/${GROUP}?includeRoles=true`), 200, group)).toEqual({
            type: 'group',
            entities: [{ id: GROUP, name: 'G' }]
        });
        expect(mod.extractEntities(get(`groups/${GROUP}`, { method: 'PUT' }), 200, group)).toEqual({
            type: 'group',
            entities: [{ id: GROUP, name: 'G' }]
        });
        expect(mod.extractEntities(get('groups?query=x'), 200, JSON.stringify([{ id: GROUP }]))).toEqual({
            type: 'group',
            entities: [{ id: GROUP }]
        });
        expect(mod.extractEntities(get(`groups/${GROUP}/posts`), 200, JSON.stringify({ posts: [] }))).toBeNull();
        expect(mod.extractEntities(get('users/usr_1/groups'), 200, JSON.stringify([{ id: 'gmem_1' }]))).toBeNull();
    });

    it('stores groups and serves them from the long window', async () => {
        await mod.writeEntities('group', [{ id: 'gmem_1' }, { id: GROUP, name: 'G' }]);
        expect(rows.size).toBe(1);
        expect((await mod.getStoredEntity('group', GROUP))?.entity).toEqual({ id: GROUP, name: 'G' });
    });

    it('drops non-world/avatar entries from collection responses', async () => {
        await mod.writeEntities('avatar', [
            { id: 'style_1', name: 'Style' },
            { id: AVATAR, name: 'A' }
        ]);
        expect(rows.size).toBe(1);
        expect(rows.has(key('avatar', AVATAR))).toBe(true);
    });

    it('merges a partial list entry over a stored full world', async () => {
        await mod.writeEntities('world', [{ id: WORLD, name: 'A', description: 'hello' }]);
        await mod.writeEntities('world', [
            { id: WORLD, name: 'B' },
            { id: OTHER_WORLD, name: 'C' }
        ]);
        expect(JSON.parse(rows.get(key('world', WORLD))[0] as string)).toEqual({
            id: WORLD,
            name: 'B',
            description: 'hello'
        });
        expect(JSON.parse(rows.get(key('world', OTHER_WORLD))[0] as string).name).toBe('C');
    });

    it('keeps worlds and avatars in separate rows', async () => {
        await mod.writeEntities('world', [{ id: WORLD, name: 'W' }]);
        await mod.writeEntities('avatar', [{ id: AVATAR, name: 'A' }]);
        expect(rows.size).toBe(2);
        expect(JSON.parse(rows.get(key('world', WORLD))[0] as string).name).toBe('W');
        expect(JSON.parse(rows.get(key('avatar', AVATAR))[0] as string).name).toBe('A');
    });

    // Every SQLite call is synchronous: one committed upsert per entity, with
    // no yield, held the event loop for every world/avatar list response.
    it('writes a large response in a few statements, yielding between chunks', async () => {
        const worlds = Array.from({ length: mod.WRITE_CHUNK * 2 + 50 }, (_, i) => ({
            id: `wrld_00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
            name: `W${i}`
        }));
        await mod.writeEntities('world', [{ id: worlds[7].id, name: 'Old', description: 'kept' }]);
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

        await mod.writeEntities('world', worlds);

        probing = false;
        const chunks = Math.ceil(worlds.length / mod.WRITE_CHUNK);
        expect(memorySqliteService.executeNonQuery).toHaveBeenCalledTimes(chunks);
        expect(turns).toBeGreaterThanOrEqual(chunks - 1);
        expect(rows.size).toBe(worlds.length);
        expect(JSON.parse(rows.get(key('world', worlds[7].id))[0] as string)).toEqual({
            id: worlds[7].id,
            name: 'W7',
            description: 'kept'
        });
    });

    it('ignores entities without a valid id for their type', async () => {
        await mod.writeEntities('world', [{ id: AVATAR }, { id: 'wrld_nope' }, { name: 'no id' }, null]);
        await mod.writeEntities('avatar', [{ id: WORLD }]);
        expect(rows.size).toBe(0);
    });
});

describe('entity-cache read side', () => {
    beforeEach(() => {
        rows.clear();
        mod.resetEntityCacheForTests();
    });

    it('serves stored entities however old they are', async () => {
        expect(await mod.getStoredEntity('world', WORLD)).toBeNull();
        await mod.writeEntities('world', [{ id: WORLD, name: 'W' }]);
        await mod.writeEntities('avatar', [{ id: AVATAR, name: 'A' }]);
        expect((await mod.getStoredEntity('world', WORLD)).entity.name).toBe('W');
        expect((await mod.getStoredEntity('avatar', AVATAR)).entity.name).toBe('A');
        rows.set(key('world', WORLD), [JSON.stringify({ id: WORLD, name: 'Ancient' }), '2020-01-01T00:00:00.000Z']);
        expect((await mod.getStoredEntity('world', WORLD)).entity.name).toBe('Ancient');
    });

    it('never serves a backfilled row as fresh, hides the flag, and clears it on a live write', async () => {
        const now = new Date().toISOString();
        rows.set(key('world', WORLD), [JSON.stringify({ id: WORLD, name: 'From log', $backfilled: true }), now]);
        expect(await mod.getFreshEntity('world', WORLD)).toBeNull();
        expect((await mod.getStoredEntity('world', WORLD)).entity).toEqual({ id: WORLD, name: 'From log' });

        await mod.writeEntities('world', [{ id: WORLD, name: 'Live' }]);
        expect(JSON.parse(rows.get(key('world', WORLD))[0] as string)).toEqual({ id: WORLD, name: 'Live' });
        expect((await mod.getFreshEntity('world', WORLD)).entity.name).toBe('Live');
    });

    it('serves only the short fresh window for cache-first reads', async () => {
        await mod.writeEntities('world', [{ id: WORLD, name: 'W' }]);
        expect((await mod.getFreshEntity('world', WORLD)).entity.name).toBe('W');

        const justOutside = new Date(Date.now() - 2 * 60 * 1000).toISOString();
        rows.set(key('world', WORLD), [JSON.stringify({ id: WORLD, name: 'Old' }), justOutside]);
        expect(await mod.getFreshEntity('world', WORLD)).toBeNull();
        // the fallback has no expiry
        expect((await mod.getStoredEntity('world', WORLD)).entity.name).toBe('Old');
    });

    it('rejects unknown or mismatched ids', async () => {
        await mod.writeEntities('world', [{ id: WORLD, name: 'W' }]);
        expect(await mod.getStoredEntity('avatar', WORLD)).toBeNull();
        expect(await mod.getStoredEntity('world', AVATAR)).toBeNull();
        expect(await mod.getStoredEntity('group', WORLD)).toBeNull();
        expect(await mod.getStoredEntity('world', '../etc')).toBeNull();
    });
});
