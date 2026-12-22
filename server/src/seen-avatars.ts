/**
 * `seen_avatars`: one row per (author, image file) ever seen in the avatar
 * feed, so the user dialog's Avatars tab can list what an author has been seen
 * wearing without scanning `<user>_feed_avatar` (millions of rows) each time.
 *
 * The feed carries the author (`owner_id`), name and image URLs but never an
 * avatar id, so rows are keyed by the image *file* id, the only stable
 * identity available. The id is resolved on click, via the avatar cache or the
 * external avatar database (`showAvatarAuthorDialog`).
 *
 * Server-owned and additive: a global table created here, not in upstream's
 * `database/index.js` (which would be a merge surface), and absent from the
 * desktop app, which simply ignores it.
 *
 * - `initUserTables` is wrapped: the user's feed table name is only known after login, so that is when the table is
 *   created and, once, backfilled from the feed in the background (resumable, batched, and never holding the event loop
 *   for more than one small batch: see `backfill`).
 * - `addAvatarToDatabase` is wrapped: every new feed event upserts its row.
 * - `getSeenAvatarsByOwner(ownerId)` is the read the client calls over RPC.
 */
import sqliteService from '../../vrcx-patched/src/services/sqlite.js';
import { extractFileId } from '../../vrcx-patched/src/shared/utils/fileUtils.js';
import { ShutdownError } from './db/gateway.ts';
import { runAsSeparateCaller } from './db/scopes.ts';
import { log } from './log.ts';
import { asText } from '../../shared/protocol/text.ts';

/** Feed rows read, merged and written per turn of the event loop. */
export const BACKFILL_BATCH = 1000;
const BACKFILL_KEY = 'seen_avatars_backfill_cursor';

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS seen_avatars (
    owner_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    avatar_name TEXT,
    image_url TEXT,
    thumbnail_image_url TEXT,
    first_seen TEXT,
    last_seen TEXT,
    PRIMARY KEY (owner_id, file_id)
)`;
const CREATE_META = `CREATE TABLE IF NOT EXISTS seen_avatars_meta (
    key TEXT PRIMARY KEY,
    value TEXT
)`;

// Newest event wins for the display fields; first_seen only ever moves back.
const MERGE = `ON CONFLICT (owner_id, file_id) DO UPDATE SET
    avatar_name = CASE WHEN excluded.last_seen >= last_seen THEN excluded.avatar_name ELSE avatar_name END,
    image_url = CASE WHEN excluded.last_seen >= last_seen THEN excluded.image_url ELSE image_url END,
    thumbnail_image_url = CASE WHEN excluded.last_seen >= last_seen THEN excluded.thumbnail_image_url ELSE thumbnail_image_url END,
    first_seen = MIN(first_seen, excluded.first_seen),
    last_seen = MAX(last_seen, excluded.last_seen)`;

const COLUMNS = 'owner_id, file_id, avatar_name, image_url, thumbnail_image_url, first_seen, last_seen';

const UPSERT = `INSERT INTO seen_avatars (${COLUMNS})
VALUES (@owner_id, @file_id, @avatar_name, @image_url, @thumbnail_image_url, @seen, @seen)
${MERGE}`;

// The same merge for a whole backfill batch: `@rows` is a JSON array of
// [owner_id, file_id, avatar_name, image_url, thumbnail_image_url, first_seen,
// last_seen]. One statement is one transaction, so a batch costs one WAL sync
// instead of one per row. `WHERE true` is what SQLite requires for an upsert
// fed by a SELECT (without it `ON CONFLICT` parses as a join constraint).
const UPSERT_BATCH = `INSERT INTO seen_avatars (${COLUMNS})
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
    json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]')
FROM json_each(@rows) WHERE true
${MERGE}`;

async function upsert({
    ownerId,
    avatarName,
    imageUrl,
    thumbnailImageUrl,
    seen
}: {
    ownerId?: string;
    avatarName?: string;
    imageUrl?: string;
    thumbnailImageUrl?: string;
    seen?: string;
}) {
    const fileId = extractFileId(imageUrl ?? '');
    // No author or no file id (e.g. a stock/icon avatar): nothing to key on.
    if (!ownerId || !fileId) {
        return;
    }
    await sqliteService.executeNonQuery(UPSERT, {
        '@owner_id': ownerId,
        '@file_id': fileId,
        '@avatar_name': avatarName ?? '',
        '@image_url': imageUrl,
        '@thumbnail_image_url': thumbnailImageUrl ?? '',
        '@seen': seen ?? new Date().toISOString()
    });
}

async function readMeta(key) {
    let value = null;
    await sqliteService.execute(
        (row) => {
            value = row[0];
        },
        'SELECT value FROM seen_avatars_meta WHERE key = @key',
        { '@key': key }
    );
    return value;
}

/**
 * Walks the feed by id in batches, so it is resumable after a restart and never
 * holds more than one batch in memory. Safe to run while new events arrive:
 * upserts are idempotent and order-independent.
 *
 * On the long-running server its statements run off the main thread, on the
 * writer worker, but the rows are still mapped here, and with a direct
 * connection (the short commands) every call is synchronous. So each batch is
 * a single read, a single write statement and the cursor update, then a real
 * yield.
 *
 * Found live (2026-12-05): this used to write one row per statement, 5000 feed
 * rows per batch. Each statement is its own commit and WAL sync, so on a
 * 396,000-row feed every batch froze the server for about 14 s (61,000 rows
 * took 170 s). During a freeze nothing else runs, and Node's own connection
 * timer fires the moment it ends, so outgoing requests failed with
 * `fetch failed (ETIMEDOUT ...)` on a healthy network (see
 * `installConnectAttemptTimeout` in globals.ts), the pipeline did not connect,
 * and a failed friends refresh logged the account out.
 */
export async function backfill(userPrefix: string) {
    let cursor = Number(await readMeta(BACKFILL_KEY)) || 0;
    const started = Date.now();
    let scanned = 0;
    for (;;) {
        const batch: Map<string, Record<string, any>> = new Map();
        let lastId = cursor;
        let count = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
        await sqliteService.execute(
            (row) => {
                const [id, createdAt, ownerId, avatarName, imageUrl, thumbnailImageUrl] = row;
                lastId = id;
                count += 1;
                const fileId = extractFileId(imageUrl ?? '');
                if (!ownerId || !fileId) {
                    return;
                }
                const key = `${ownerId}\u0000${fileId}`;
                const existing = batch.get(key);
                if (!existing) {
                    batch.set(key, {
                        ownerId,
                        fileId,
                        avatarName,
                        imageUrl,
                        thumbnailImageUrl,
                        first: createdAt,
                        last: createdAt
                    });
                    return;
                }
                if (createdAt >= existing.last) {
                    Object.assign(existing, { avatarName, imageUrl, thumbnailImageUrl, last: createdAt });
                }
                if (createdAt < existing.first) {
                    existing.first = createdAt;
                }
            },
            `SELECT id, created_at, owner_id, avatar_name, current_avatar_image_url, current_avatar_thumbnail_image_url FROM ${userPrefix}_feed_avatar WHERE id > @cursor ORDER BY id LIMIT ${BACKFILL_BATCH}`,
            { '@cursor': cursor }
        );
        if (count === 0) {
            break;
        }
        if (batch.size > 0) {
            const now = new Date().toISOString();
            const rows = [...batch.values()].map((entry) => [
                entry.ownerId,
                entry.fileId,
                entry.avatarName ?? '',
                entry.imageUrl,
                entry.thumbnailImageUrl ?? '',
                entry.first ?? now,
                entry.last ?? now
            ]);
            // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
            await sqliteService.executeNonQuery(UPSERT_BATCH, { '@rows': JSON.stringify(rows) });
        }
        cursor = lastId;
        scanned += count;
        // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
        await sqliteService.executeNonQuery(
            'INSERT INTO seen_avatars_meta (key, value) VALUES (@key, @value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            { '@key': BACKFILL_KEY, '@value': String(cursor) }
        );
        // A real yield: timers and sockets get a turn before the next batch.
        // oxlint-disable-next-line eslint/no-await-in-loop -- yields between batches
        await new Promise((resolve) => setImmediate(resolve));
    }
    if (scanned > 0) {
        log.info(`seen_avatars backfill: scanned ${scanned} feed rows in ${Date.now() - started}ms`);
    }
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
 * @param database The real `database` facade
 */
export function installSeenAvatars(database: Record<string, Function>, dbVars: { userPrefix: string }) {
    const originalInit = database.initUserTables.bind(database);
    database.initUserTables = async function seenAvatarsInit(userId) {
        const result = await originalInit(userId);
        await sqliteService.executeNonQuery(CREATE_TABLE);
        await sqliteService.executeNonQuery(CREATE_META);
        const prefix = dbVars.userPrefix;
        // Background, not awaited: a large feed must not delay login. A caller
        // of its own, so its statements are not counted as the login call's.
        runAsSeparateCaller(() => backfill(prefix)).catch((err) => logBackfillFailure('seen_avatars', err));
        return result;
    };

    const originalAdd = database.addAvatarToDatabase.bind(database);
    database.addAvatarToDatabase = async function seenAvatarsAdd(entry) {
        const row = await originalAdd(entry);
        try {
            await upsert({
                ownerId: entry.ownerId,
                avatarName: entry.avatarName,
                imageUrl: entry.currentAvatarImageUrl,
                thumbnailImageUrl: entry.currentAvatarThumbnailImageUrl,
                seen: entry.created_at
            });
        } catch (err) {
            // Never fail the feed write over a derived index.
            log.warn(`seen_avatars upsert failed: ${err.message}`);
        }
        return row;
    };

    database.getSeenAvatarsByOwner = getSeenAvatarsByOwner;
}

/** The read the client calls over RPC. */
async function getSeenAvatarsByOwner(ownerId) {
    const rows = [];
    await sqliteService.execute(
        (row) => {
            rows.push({
                ownerId: row[0],
                fileId: row[1],
                name: row[2],
                imageUrl: row[3],
                thumbnailImageUrl: row[4],
                firstSeen: row[5],
                lastSeen: row[6]
            });
        },
        'SELECT owner_id, file_id, avatar_name, image_url, thumbnail_image_url, first_seen, last_seen FROM seen_avatars WHERE owner_id = @owner_id ORDER BY last_seen DESC',
        { '@owner_id': ownerId }
    );
    return rows;
}
