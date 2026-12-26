/**
 * `seen_avatars` (server/src/seen-avatars.ts): the per-author index of avatars
 * seen in the feed, kept up to date on every avatar event and backfilled from
 * the existing feed once.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase } from '../src/db/database.ts';
import { BACKFILL_BATCH, backfill } from '../src/seen-avatars.ts';
import { recordStatementScopes } from './helpers/statement-scopes.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const AUTHOR = 'usr_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FILE_A = 'file_11111111-1111-1111-1111-111111111111';
const FILE_B = 'file_22222222-2222-2222-2222-222222222222';
const url = (file, v = 1) => `https://api.vrchat.cloud/api/1/file/${file}/${v}/file`;

describe('seen_avatars', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-seen-avatars-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await migrate(handle, { userId: USER_ID });
    });

    afterEach(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const event = (overrides?) => ({
        created_at: '2026-09-01T10:00:00.000Z',
        userId: 'usr_wearer',
        displayName: 'Wearer',
        ownerId: AUTHOR,
        avatarName: 'Cool Avatar',
        currentAvatarImageUrl: url(FILE_A),
        currentAvatarThumbnailImageUrl: `${url(FILE_A)}/256`,
        previousCurrentAvatarImageUrl: '',
        previousCurrentAvatarThumbnailImageUrl: '',
        ...overrides
    });

    /** The feed saw the avatar, then saw it again, renamed */
    const seenOnce = () => handle.database.addAvatarToDatabase(event());
    const seenTwice = async () => {
        await seenOnce();
        await handle.database.addAvatarToDatabase(
            event({
                created_at: '2026-09-02T10:00:00.000Z',
                userId: 'usr_other',
                avatarName: 'Cool Avatar v2',
                currentAvatarImageUrl: url(FILE_A, 2)
            })
        );
    };

    it('runs the login backfill as a caller of its own, outside the initUserTables call', async () => {
        const recorded = recordStatementScopes();
        try {
            await handle.database.initUserTables(USER_ID);
            await vi.waitFor(() =>
                expect(recorded.statements.some(({ sql }) => /_feed_avatar WHERE id > @cursor/.test(sql))).toBe(true)
            );
        } finally {
            recorded.restore();
        }
        const login = recorded.statements[0].scope;
        expect(login).toBeDefined();
        const backfillScopes = recorded.statements
            .filter(({ sql }) => /_feed_avatar WHERE id > @cursor/.test(sql))
            .map(({ scope }) => scope);
        expect(backfillScopes.every((scope) => scope !== undefined && scope !== login)).toBe(true);
    });

    it('records an avatar the first time a feed event sees it', async () => {
        await seenOnce();
        const rows = await handle.database.getSeenAvatarsByOwner(AUTHOR);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            ownerId: AUTHOR,
            fileId: FILE_A,
            name: 'Cool Avatar',
            firstSeen: '2026-09-01T10:00:00.000Z',
            lastSeen: '2026-09-01T10:00:00.000Z'
        });
    });

    it('keeps one row per file, updating last_seen and the newest name', async () => {
        await seenTwice();
        const rows = await handle.database.getSeenAvatarsByOwner(AUTHOR);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            name: 'Cool Avatar v2',
            firstSeen: '2026-09-01T10:00:00.000Z',
            lastSeen: '2026-09-02T10:00:00.000Z'
        });
    });

    it('ignores events without an author or a file id, and other authors', async () => {
        await seenOnce();
        await handle.database.addAvatarToDatabase(event({ created_at: '2026-09-03T10:00:00.000Z', ownerId: '' }));
        await handle.database.addAvatarToDatabase(
            event({
                created_at: '2026-09-03T11:00:00.000Z',
                currentAvatarImageUrl: 'https://example.com/none.png'
            })
        );
        expect(await handle.database.getSeenAvatarsByOwner(AUTHOR)).toHaveLength(1);
        expect(await handle.database.getSeenAvatarsByOwner('usr_nobody')).toEqual([]);
    });

    it('backfills existing feed rows, newest first, and is idempotent', async () => {
        await seenOnce();
        const prefix = handle.dbVars.userPrefix;
        const insert = (created, file, name) =>
            handle.sqlite.ExecuteNonQuery(
                `INSERT INTO ${prefix}_feed_avatar (created_at, user_id, display_name, owner_id, avatar_name, current_avatar_image_url, current_avatar_thumbnail_image_url, previous_current_avatar_image_url, previous_current_avatar_thumbnail_image_url) VALUES (@c, 'usr_x', 'X', @o, @n, @u, '', '', '')`,
                { '@c': created, '@o': AUTHOR, '@n': name, '@u': url(file) }
            );
        insert('2026-01-01T00:00:00.000Z', FILE_B, 'Old B');
        insert('2026-02-01T00:00:00.000Z', FILE_B, 'New B');

        await backfill(prefix);
        await backfill(prefix);

        const rows = await handle.database.getSeenAvatarsByOwner(AUTHOR);
        expect(rows.map((r) => r.fileId)).toEqual([FILE_A, FILE_B]);
        expect(rows.find((r) => r.fileId === FILE_B)).toMatchObject({
            name: 'New B',
            firstSeen: '2026-01-01T00:00:00.000Z',
            lastSeen: '2026-02-01T00:00:00.000Z'
        });
    });

    // Every SQLite call is synchronous, so a batch that writes row by row
    // freezes the whole server for as long as the batch takes (found live:
    // ~14 s per batch, which broke outgoing requests). The write count must
    // follow the number of batches, never the number of rows.
    it('writes a batch in one statement and yields between batches', async () => {
        const prefix = handle.dbVars.userPrefix;
        const bulkAuthor = 'usr_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
        const total = BACKFILL_BATCH * 2 + 500;
        const files = 700;
        const stamp = (i) => new Date(Date.UTC(2026, 2, 1, 0, 0, i)).toISOString();
        // Row i wears file (i % files), so every file recurs across batches.
        handle.sqlite.ExecuteNonQuery(
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < @total)
             INSERT INTO ${prefix}_feed_avatar (created_at, user_id, display_name, owner_id, avatar_name, current_avatar_image_url, current_avatar_thumbnail_image_url, previous_current_avatar_image_url, previous_current_avatar_thumbnail_image_url)
             SELECT printf('2026-03-01T%02d:%02d:%02d.000Z', i / 3600, (i / 60) % 60, i % 60), 'usr_x', 'X', @owner, 'Bulk ' || i,
                 'https://api.vrchat.cloud/api/1/file/file_' || printf('%08d', i % @files) || '/1/file', '', '', ''
             FROM n`,
            { '@total': total, '@owner': bulkAuthor, '@files': files }
        );

        const writes = vi.spyOn(handle.sqlite, 'ExecuteNonQuery');
        let turns = 0;
        let probing = true;
        const probe = () => {
            if (probing) {
                turns += 1;
                setImmediate(probe);
            }
        };
        setImmediate(probe);

        await backfill(prefix);

        probing = false;
        const writeCount = writes.mock.calls.length;
        writes.mockRestore();
        const batches = Math.ceil(total / BACKFILL_BATCH);
        // One merge and one cursor update per batch.
        expect(writeCount).toBeGreaterThan(0);
        expect(writeCount).toBeLessThanOrEqual(batches * 2);
        expect(turns).toBeGreaterThanOrEqual(batches - 1);

        const rows = await handle.database.getSeenAvatarsByOwner(bulkAuthor);
        expect(rows).toHaveLength(files);
        // File 5 is seen in every batch: the merge has to keep the earliest
        // first_seen and take the name from the latest sighting.
        const lastSighting = 5 + files * Math.floor((total - 5) / files);
        expect(rows.find((r) => r.fileId === 'file_00000005')).toMatchObject({
            name: `Bulk ${lastSighting}`,
            firstSeen: stamp(5),
            lastSeen: stamp(lastSighting)
        });
    });
});
