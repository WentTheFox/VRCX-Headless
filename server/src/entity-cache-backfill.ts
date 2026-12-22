/**
 * Fills `entity_cache` (`entity-cache.ts`) from data the database already
 * holds, so a world, avatar or group that VRChat deleted before the cache
 * existed can still be opened from its last known name and image.
 *
 * Sources, and what each can tell us:
 *
 * - `cache_world`/`cache_avatar` (upstream's own global caches): most fields of a world/avatar, dated by `added_at`.
 * - `gamelog_location` and `<user>_feed_gps`: the world id (from the location) and name, and the group id
 *   (`~group(grp_…)`) and name of group instances.
 * - `<user>_notifications`: the world of an invite (its `world_id` is a full location; the stored row has no group name,
 *   only the id, so it adds nothing for groups), and `groupChange` rows (group id, name and icon).
 * - `<user>_notifications_v2`: `group.*` notifications carry `groupId` and `groupName` in `data`, and
 *   `group.event.created` the owning group as `ownerId`/`ownerName`. Their `image_url` is not used: on announcements it
 *   is the post's image, not the group's icon.
 *
 * Rules:
 *
 * - The newest information wins. A candidate newer than the stored row is merged over it (fields it does not carry are
 *   kept) and the row takes the candidate's time. An older candidate only fills fields the row lacks.
 * - Rows written or updated with newer data here are flagged `$backfilled`, so `getFreshEntity` never serves them in
 *   place of a live answer; a real VRChat response clears the flag.
 * - Each source is walked by `rowid` with a cursor in `entity_cache_meta`, so the job is resumable, and a later start
 *   only reads rows added since. Same batching as `seen-avatars.ts`: one read and one write statement per batch, then a
 *   real yield, so the event loop is never held for long (see that file's `backfill` for what a long hold breaks).
 *
 * Server-owned and additive, like `seen_avatars`.
 */
import sqliteService from '../../vrcx-patched/src/services/sqlite.js';
import { ShutdownError } from './db/gateway.ts';
import { runAsSeparateCaller } from './db/scopes.ts';
import { ensureTable, isValidId } from './entity-cache.ts';
import { log } from './log.ts';
import { asText } from '../../shared/protocol/text.ts';

/** Source rows read per turn of the event loop. */
export const BACKFILL_BATCH = 1000;

const CREATE_META = `CREATE TABLE IF NOT EXISTS entity_cache_meta (
    key TEXT PRIMARY KEY,
    value TEXT
)`;

// `@rows` is a JSON array of [id, data, fetched_at]. `WHERE true` is what
// SQLite needs for an upsert fed by a SELECT.
const UPSERT_BATCH = `INSERT INTO entity_cache (entity_type, entity_id, data, fetched_at)
SELECT @type, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(@rows) WHERE true
ON CONFLICT (entity_type, entity_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`;

const READ_BATCH = `SELECT entity_id, data, fetched_at FROM entity_cache
WHERE entity_type = @type AND entity_id IN (SELECT value FROM json_each(@ids))`;

export type EntityType = 'world' | 'avatar' | 'group';
export type Candidate = { type: EntityType; id: string; at: string; fields: Record<string, unknown> };
export type Source = { table: string; columns: string; map: (row: any[]) => (Candidate | null)[] };

export function worldIdOf(location: unknown): string | null {
    if (typeof location !== 'string') {
        return null;
    }
    const id = location.split(':')[0];
    return id.startsWith('wrld_') ? id : null;
}

export function groupIdOf(location: unknown): string | null {
    if (typeof location !== 'string') {
        return null;
    }
    return /~group\((grp_[^)]+)\)/.exec(location)?.[1] ?? null;
}

function parseObject(text: unknown): Record<string, any> {
    if (typeof text !== 'string' || !text) {
        return {};
    }
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
}

/**
 * @returns Null when the id is not one of `type`, the time is unreadable, or no field has a value
 */
export function candidate(
    type: EntityType,
    id: unknown,
    at: unknown,
    fields: Record<string, unknown>
): Candidate | null {
    if (!isValidId(type, id)) {
        return null;
    }
    const time = Date.parse(asText(at ?? ''));
    if (!Number.isFinite(time)) {
        return null;
    }
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value !== null && value !== undefined && value !== '') {
            kept[key] = value;
        }
    }
    if (Object.keys(kept).length === 0) {
        return null;
    }
    return { type, id, at: new Date(time).toISOString(), fields: kept };
}

function cacheTableMap(type: EntityType): Source['map'] {
    return ([
        id,
        addedAt,
        authorId,
        authorName,
        createdAt,
        description,
        imageUrl,
        name,
        releaseStatus,
        thumbnailImageUrl,
        updatedAt,
        version
    ]) => [
        candidate(type, id, addedAt, {
            name,
            authorId,
            authorName,
            created_at: createdAt,
            description,
            imageUrl,
            releaseStatus,
            thumbnailImageUrl,
            updated_at: updatedAt,
            version
        })
    ];
}

const CACHE_TABLE_COLUMNS =
    'id, added_at, author_id, author_name, created_at, description, image_url, name, release_status, thumbnail_image_url, updated_at, version';

/**
 * @returns In order: richest first
 */
export function sources(userPrefix: string | undefined): Source[] {
    const list: Source[] = [
        { table: 'cache_world', columns: CACHE_TABLE_COLUMNS, map: cacheTableMap('world') },
        { table: 'cache_avatar', columns: CACHE_TABLE_COLUMNS, map: cacheTableMap('avatar') },
        {
            table: 'gamelog_location',
            columns: 'created_at, location, world_id, world_name, group_name',
            map: ([at, location, worldId, worldName, groupName]) => [
                candidate('world', worldIdOf(worldId) ?? worldIdOf(location), at, { name: worldName }),
                candidate('group', groupIdOf(location), at, { name: groupName })
            ]
        }
    ];
    if (userPrefix) {
        list.push(
            {
                table: `${userPrefix}_feed_gps`,
                columns: 'created_at, location, world_name, group_name',
                map: ([at, location, worldName, groupName]) => [
                    candidate('world', worldIdOf(location), at, { name: worldName }),
                    candidate('group', groupIdOf(location), at, { name: groupName })
                ]
            },
            {
                table: `${userPrefix}_notifications`,
                columns: 'created_at, type, sender_user_id, sender_username, world_id, world_name, image_url',
                map: ([at, type, senderUserId, senderUsername, worldId, worldName, imageUrl]) => [
                    candidate('world', worldIdOf(worldId), at, { name: worldName }),
                    type === 'groupChange'
                        ? candidate('group', senderUserId, at, { name: senderUsername, iconUrl: imageUrl })
                        : null
                ]
            },
            {
                table: `${userPrefix}_notifications_v2`,
                columns: 'created_at, type, data',
                map: ([at, type, data]) => {
                    if (typeof type !== 'string' || !type.startsWith('group.')) {
                        return [];
                    }
                    const d = parseObject(data);
                    return [
                        candidate('group', d.groupId, at, { name: d.groupName }),
                        candidate('group', d.ownerId, at, { name: d.ownerName })
                    ];
                }
            }
        );
    }
    return list;
}

/**
 * Folds a candidate into a batch's map: the newer one's fields win, the older
 * one only fills gaps.
 */
function fold(batch: Map<string, Candidate>, next: Candidate) {
    const key = `${next.type}\u0000${next.id}`;
    const current = batch.get(key);
    if (!current) {
        batch.set(key, { ...next, fields: { ...next.fields } });
    } else if (next.at >= current.at) {
        current.fields = { ...current.fields, ...next.fields };
        current.at = next.at;
    } else {
        current.fields = { ...next.fields, ...current.fields };
    }
}

function isEmpty(value: unknown): boolean {
    return value === null || value === undefined || value === '';
}

/**
 * What to store for one candidate, given the stored row (if any).
 *
 * @returns Null when nothing would change
 */
export function mergeCandidate(
    item: Candidate,
    stored: { data: Record<string, any>; fetchedAt: string } | undefined
): { data: Record<string, any>; fetchedAt: string } | null {
    if (!stored) {
        return { data: { id: item.id, ...item.fields, $backfilled: true }, fetchedAt: item.at };
    }
    const storedTime = Date.parse(stored.fetchedAt);
    if (!Number.isFinite(storedTime) || Date.parse(item.at) > storedTime) {
        const changed = Object.entries(item.fields).some(([key, value]) => stored.data[key] !== value);
        if (!changed) {
            return null;
        }
        return { data: { ...stored.data, ...item.fields, $backfilled: true }, fetchedAt: item.at };
    }
    const gaps: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item.fields)) {
        if (isEmpty(stored.data[key])) {
            gaps[key] = value;
        }
    }
    if (Object.keys(gaps).length === 0) {
        return null;
    }
    return { data: { ...stored.data, ...gaps }, fetchedAt: stored.fetchedAt };
}

/**
 * @returns Rows written
 */
async function apply(batch: Map<string, Candidate>): Promise<number> {
    const byType: Map<EntityType, Candidate[]> = new Map();
    for (const item of batch.values()) {
        const list = byType.get(item.type) ?? [];
        list.push(item);
        byType.set(item.type, list);
    }
    let written = 0;
    for (const [type, items] of byType) {
        const stored: Map<string, { data: Record<string, any>; fetchedAt: string }> = new Map();
        // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
        await sqliteService.execute(
            (row) => {
                try {
                    stored.set(row[0], { data: JSON.parse(row[1]), fetchedAt: row[2] });
                } catch {
                    // unreadable row: replaced below as if absent
                }
            },
            READ_BATCH,
            { '@type': type, '@ids': JSON.stringify(items.map((item) => item.id)) }
        );
        const rows = [];
        for (const item of items) {
            const merged = mergeCandidate(item, stored.get(item.id));
            if (merged) {
                rows.push([item.id, JSON.stringify(merged.data), merged.fetchedAt]);
            }
        }
        if (rows.length > 0) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
            await sqliteService.executeNonQuery(UPSERT_BATCH, { '@type': type, '@rows': JSON.stringify(rows) });
            written += rows.length;
        }
    }
    return written;
}

async function readMeta(key: string): Promise<string | null> {
    let value = null;
    await sqliteService.execute(
        (row) => {
            value = row[0];
        },
        'SELECT value FROM entity_cache_meta WHERE key = @key',
        { '@key': key }
    );
    return value;
}

async function tableExists(table: string): Promise<boolean> {
    let found = false;
    await sqliteService.execute(
        () => {
            found = true;
        },
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = @name",
        { '@name': table }
    );
    return found;
}

async function backfillSource(source: Source): Promise<{ scanned: number; written: number }> {
    const key = `cursor:${source.table}`;
    let cursor = Number(await readMeta(key)) || 0;
    let scanned = 0;
    let written = 0;
    for (;;) {
        const batch: Map<string, Candidate> = new Map();
        let lastRowid = cursor;
        let count = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
        await sqliteService.execute(
            (row) => {
                lastRowid = row[0];
                count += 1;
                for (const item of source.map(row.slice(1))) {
                    if (item) {
                        fold(batch, item);
                    }
                }
            },
            `SELECT rowid, ${source.columns} FROM "${source.table}" WHERE rowid > @cursor ORDER BY rowid LIMIT ${BACKFILL_BATCH}`,
            { '@cursor': cursor }
        );
        if (count === 0) {
            break;
        }
        if (batch.size > 0) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
            written += await apply(batch);
        }
        cursor = lastRowid;
        scanned += count;
        // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
        await sqliteService.executeNonQuery(
            'INSERT INTO entity_cache_meta (key, value) VALUES (@key, @value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            { '@key': key, '@value': String(cursor) }
        );
        // A real yield: timers and sockets get a turn before the next batch.
        // oxlint-disable-next-line eslint/no-await-in-loop -- yields between batches
        await new Promise((resolve) => setImmediate(resolve));
    }
    return { scanned, written };
}

let running: Promise<void> | null = null;

/**
 * Runs every source once, resuming from its cursor. A call while a run is in
 * progress joins that run.
 */
export function backfillEntityCache(userPrefix: string | undefined): Promise<void> {
    running ??= (async () => {
        try {
            if (!(await ensureTable())) {
                return;
            }
            await sqliteService.executeNonQuery(CREATE_META);
            const started = Date.now();
            let scanned = 0;
            let written = 0;
            for (const source of sources(userPrefix)) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- one source at a time, for the same reason as the batches
                if (!(await tableExists(source.table))) {
                    continue;
                }
                // oxlint-disable-next-line eslint/no-await-in-loop -- one source at a time, for the same reason as the batches
                const result = await backfillSource(source);
                scanned += result.scanned;
                written += result.written;
            }
            if (scanned > 0) {
                log.info(
                    `entity_cache backfill: scanned ${scanned} rows, wrote ${written} entities in ${Date.now() - started}ms`
                );
            }
        } finally {
            running = null;
        }
    })();
    return running;
}

/**
 * A backfill cut short by shutdown resumes from its cursor at the next start,
 * so that is not worth a warning, as with the other work shutdown refuses.
 */
function logBackfillFailure(table: string, err: unknown) {
    const message = err instanceof Error ? err.message : asText(err);
    if (err instanceof ShutdownError) {
        log.debug(`${table} backfill stopped by shutdown: ${message}`);
        return;
    }
    log.warn(`${table} backfill failed: ${message}`);
}

/**
 * Runs the backfill in the background after each login, when the user's
 * table prefix is known (same hook as `seen-avatars.ts`).
 *
 * @param database The real `database` facade
 */
export function installEntityCacheBackfill(database: Record<string, Function>, dbVars: { userPrefix: string }) {
    const originalInit = database.initUserTables.bind(database);
    database.initUserTables = async function entityCacheBackfillInit(userId) {
        const result = await originalInit(userId);
        // Background, not awaited: a large history must not delay login. A
        // caller of its own, so its statements are not counted as the login call's.
        runAsSeparateCaller(() => backfillEntityCache(dbVars.userPrefix)).catch((err) =>
            logBackfillFailure('entity_cache', err)
        );
        return result;
    };
}
