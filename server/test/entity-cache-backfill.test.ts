/**
 * `entity-cache-backfill.js`: fills `entity_cache` from past logs and
 * notifications, newest information first, never over newer data.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase } from '../src/db/database.ts';
import { backfillEntityCache, candidate, groupIdOf, mergeCandidate, worldIdOf } from '../src/entity-cache-backfill.ts';
import { getFreshEntity, getStoredEntity, writeEntities } from '../src/entity-cache.ts';
import { recordStatementScopes } from './helpers/statement-scopes.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const PREFIX = 'usr12345678123412341234123456789abc';
const WORLD = 'wrld_00000000-0000-0000-0000-000000000001';
const WORLD_2 = 'wrld_00000000-0000-0000-0000-000000000002';
const GROUP = 'grp_00000000-0000-0000-0000-000000000003';
const GROUP_2 = 'grp_00000000-0000-0000-0000-000000000004';
const GROUP_3 = 'grp_00000000-0000-0000-0000-000000000005';
const AVATAR = 'avtr_00000000-0000-0000-0000-000000000006';
const location = (world, group) => `${world}:12345~group(${group})~groupAccessType(public)~region(eu)`;

describe('entity cache backfill helpers', () => {
    it('reads world and group ids from locations', () => {
        expect(worldIdOf(location(WORLD, GROUP))).toBe(WORLD);
        expect(groupIdOf(location(WORLD, GROUP))).toBe(GROUP);
        expect(worldIdOf('private')).toBeNull();
        expect(groupIdOf(`${WORLD}:1~private(usr_1)`)).toBeNull();
    });

    it('drops empty fields, bad ids and bad times', () => {
        expect(candidate('group', GROUP, '2026-01-01T00:00:00.000Z', { name: 'G', iconUrl: '' })).toEqual({
            type: 'group',
            id: GROUP,
            at: '2026-01-01T00:00:00.000Z',
            fields: { name: 'G' }
        });
        expect(candidate('group', GROUP, '2026-01-01T00:00:00.000Z', { name: '' })).toBeNull();
        expect(candidate('group', WORLD, '2026-01-01T00:00:00.000Z', { name: 'G' })).toBeNull();
        expect(candidate('group', GROUP, 'not a date', { name: 'G' })).toBeNull();
    });

    it('lets newer data win and older data only fill gaps', () => {
        const item = {
            type: 'world' as const,
            id: WORLD,
            at: '2026-02-01T00:00:00.000Z',
            fields: { name: 'New', imageUrl: 'i' }
        };
        expect(mergeCandidate(item, undefined)).toEqual({
            data: { id: WORLD, name: 'New', imageUrl: 'i', $backfilled: true },
            fetchedAt: item.at
        });
        const older = { data: { id: WORLD, name: 'Old', authorId: 'usr_a' }, fetchedAt: '2026-01-01T00:00:00.000Z' };
        expect(mergeCandidate(item, older)).toEqual({
            data: { id: WORLD, name: 'New', imageUrl: 'i', authorId: 'usr_a', $backfilled: true },
            fetchedAt: item.at
        });
        const newer = { data: { id: WORLD, name: 'Live' }, fetchedAt: '2026-03-01T00:00:00.000Z' };
        expect(mergeCandidate(item, newer)).toEqual({
            data: { id: WORLD, name: 'Live', imageUrl: 'i' },
            fetchedAt: newer.fetchedAt
        });
        expect(
            mergeCandidate(item, { data: { id: WORLD, name: 'Live', imageUrl: 'x' }, fetchedAt: newer.fetchedAt })
        ).toBeNull();
    });
});

describe('backfillEntityCache', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;
    const run = (sql, args?) => handle.sqlite.ExecuteNonQuery(sql, args);

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-entity-backfill-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await migrate(handle, { userId: USER_ID });
        // migrate's login hook starts a run on empty tables; let it finish.
        await backfillEntityCache(PREFIX);
    });

    afterAll(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(() => {
        run('DELETE FROM entity_cache');
        run('DELETE FROM entity_cache_meta');
        // The source the tests write to: a row of an earlier test would win over this one's.
        run('DELETE FROM gamelog_location');
    });

    it('runs the login backfill as a caller of its own, outside the initUserTables call', async () => {
        const recorded = recordStatementScopes();
        try {
            await handle.database.initUserTables(USER_ID);
            await vi.waitFor(() =>
                expect(recorded.statements.some(({ sql }) => /entity_cache_meta/.test(sql))).toBe(true)
            );
        } finally {
            recorded.restore();
        }
        const login = recorded.statements[0].scope;
        expect(login).toBeDefined();
        const backfillScopes = recorded.statements
            .filter(({ sql }) => /entity_cache_meta/.test(sql))
            .map(({ scope }) => scope);
        expect(backfillScopes.every((scope) => scope !== undefined && scope !== login)).toBe(true);
        // Let that run finish before the next test empties its tables.
        await backfillEntityCache(PREFIX);
    });

    it('fills worlds, groups and avatars from every source', async () => {
        run(
            `INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) VALUES
            ('2026-01-01T00:00:00.000Z', @loc, @world, 'World One', 0, 'Group Old Name'),
            ('2026-01-02T00:00:00.000Z', @loc, @world, 'World One', 0, 'Group New Name')`,
            { '@loc': location(WORLD, GROUP), '@world': WORLD }
        );
        run(
            `INSERT INTO ${PREFIX}_feed_gps (created_at, user_id, display_name, location, world_name, previous_location, time, group_name)
            VALUES ('2026-01-03T00:00:00.000Z', 'usr_f', 'F', @loc, 'World Two', '', 0, '')`,
            { '@loc': `${WORLD_2}:1` }
        );
        run(
            `INSERT INTO ${PREFIX}_notifications (id, created_at, type, sender_user_id, sender_username, world_id, world_name, image_url)
            VALUES ('n1', '2026-01-04T00:00:00.000Z', 'groupChange', @group, 'Changed Group', '', '', 'https://icon'),
                   ('n2', '2026-01-04T00:00:00.000Z', 'invite', 'usr_f', 'F', @loc, 'World Two Renamed', '')`,
            { '@group': GROUP_2, '@loc': location(WORLD_2, GROUP) }
        );
        run(
            `INSERT INTO ${PREFIX}_notifications_v2 (id, created_at, type, data, details) VALUES
            ('v1', '2026-01-05T00:00:00.000Z', 'group.announcement', @a, '{}'),
            ('v2', '2026-01-05T00:00:00.000Z', 'group.event.created', @e, '{}'),
            ('v3', '2026-01-05T00:00:00.000Z', 'invite', @a, '{}')`,
            {
                '@a': JSON.stringify({ groupId: GROUP, groupName: 'Group Newest Name' }),
                '@e': JSON.stringify({ ownerId: GROUP_3, ownerName: 'Event Group' })
            }
        );
        run(
            `INSERT INTO cache_avatar (id, added_at, author_id, author_name, name, image_url, release_status)
            VALUES (@id, '2025-06-01T00:00:00.000Z', 'usr_a', 'A', 'Avatar', 'https://img', 'private')`,
            { '@id': AVATAR }
        );

        await backfillEntityCache(PREFIX);

        expect((await getStoredEntity('world', WORLD)).entity).toEqual({ id: WORLD, name: 'World One' });
        expect((await getStoredEntity('world', WORLD_2)).entity.name).toBe('World Two Renamed');
        expect((await getStoredEntity('group', GROUP)).entity.name).toBe('Group Newest Name');
        expect((await getStoredEntity('group', GROUP_2)).entity).toEqual({
            id: GROUP_2,
            name: 'Changed Group',
            iconUrl: 'https://icon'
        });
        expect((await getStoredEntity('group', GROUP_3)).entity.name).toBe('Event Group');
        expect((await getStoredEntity('avatar', AVATAR)).entity).toMatchObject({
            name: 'Avatar',
            authorName: 'A',
            releaseStatus: 'private'
        });
        // The client says a copy rebuilt from history is missing most details.
        expect((await getStoredEntity('group', GROUP)).backfilled).toBe(true);
        // Old rows stay usable (no expiry), and backfilled rows are never fresh.
        expect((await getStoredEntity('world', WORLD)).fetchedAt).toBe(Date.parse('2026-01-02T00:00:00.000Z'));
    });

    it('does not overwrite newer live data, and a live write clears the flag', async () => {
        await writeEntities('world', [{ id: WORLD, name: 'Live Name', authorId: 'usr_live' }]);
        run(
            `INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name)
            VALUES ('2020-01-01T00:00:00.000Z', @loc, @world, 'Ancient Name', 0, '')`,
            { '@loc': `${WORLD}:99`, '@world': WORLD }
        );

        await backfillEntityCache(PREFIX);

        expect(await getStoredEntity('world', WORLD)).toMatchObject({
            entity: { id: WORLD, name: 'Live Name', authorId: 'usr_live' },
            backfilled: false
        });
        expect((await getStoredEntity('world', WORLD)).entity).toEqual({
            id: WORLD,
            name: 'Live Name',
            authorId: 'usr_live'
        });
        expect((await getFreshEntity('world', WORLD))?.entity.name).toBe('Live Name');

        run('DELETE FROM entity_cache_meta');
        run('DELETE FROM entity_cache');
        await backfillEntityCache(PREFIX);
        expect(await getFreshEntity('world', WORLD)).toBeNull();
        await writeEntities('world', [{ id: WORLD, name: 'Live Again' }]);
        expect((await getFreshEntity('world', WORLD))?.entity.name).toBe('Live Again');
    });

    it('resumes from its cursor instead of rescanning', async () => {
        run(
            `INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name)
            VALUES ('2026-01-06T00:00:00.000Z', @loc, @world, 'Resumed World', 0, '')`,
            { '@loc': `${WORLD}:7`, '@world': WORLD }
        );
        await backfillEntityCache(PREFIX);
        const before = handle.sqlite.Execute(
            "SELECT key, value FROM entity_cache_meta WHERE key = 'cursor:gamelog_location'"
        );
        run('DELETE FROM entity_cache');
        await backfillEntityCache(PREFIX);
        const after = handle.sqlite.Execute('SELECT COUNT(*) FROM entity_cache');
        expect(before[0][1]).not.toBe('0');
        expect(after[0][0]).toBe(0);
    });
});
