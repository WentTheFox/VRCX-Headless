/**
 * `entity_cache`: a persistent copy of the worlds and avatars VRChat has shown
 * this server, so one that later becomes unavailable (deleted, made private or
 * delisted) can still be rendered from its last known data.
 *
 * Companion to `user-cache.js`, and deliberately the same shape:
 *
 *  - **Writes** happen at the one choke point every VRChat response passes
 *    through, the WebApi shim ({@link recordFromResponse}): `GET worlds/{id}`,
 *    the `worlds`, `worlds/active`, `worlds/recent` and `worlds/favorites`
 *    lists, the matching `avatars/{id}`/`avatars`/`avatars/favorites`
 *    endpoints, and a single-entity `PUT` (so `saveWorld`/`saveAvatar` update
 *    the row the cache-first read would otherwise answer from). That covers
 *    fetches made by the server's own stores and by clients proxying through
 *    `/api/rpc`, without touching a single upstream call site.
 *  - **Reads** go through {@link getFreshEntity} (cache-first, very short
 *    window) and {@link getStoredEntity} (last-known fallback), both exposed to
 *    clients as the `entitycache` RPC target (`window.EntityCache`).
 *
 * Two different windows, for two different jobs:
 *
 *  - **Fresh** (`VRCX_ENTITY_CACHE_FRESH_TTL`, default 60 s): the client may
 *    answer straight from this table instead of asking VRChat, so repeated
 *    lookups of the same world/avatar in a short span (dialog reopened, two
 *    clients, instance refreshes) cost nothing. Kept short so it cannot hide a
 *    real change for long.
 *  - **Stored** (`VRCX_ENTITY_CACHE_TTL`, default 30 days): used only when
 *    VRChat says the entity is gone (`403`/`404`, or the `-1` its own
 *    recent-failure bail produces). This is the "unavailable worlds keep their
 *    last data" window and can be much longer, since a deleted entity will
 *    never produce a fresher answer.
 *
 * Rows are not deleted when they expire (same as the user cache); raising
 * either TTL makes old rows usable again.
 *
 * Server-owned and additive, like `discord_ids` and `public_user_cache`:
 * created here, not in upstream's `database/index.js`, and ignored by the
 * desktop app.
 */
import sqliteService from '../../src/services/sqlite.js';
import { log } from './log.js';

const TYPES = Object.freeze(['world', 'avatar']);

const ID_PATTERNS = Object.freeze({
    world: /^wrld_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    avatar: /^avtr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
});

const DEFAULT_STORED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_FRESH_TTL_MS = 60 * 1000;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS entity_cache (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    data TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id)
)`;
// `@rows` is a JSON array of [entity_id, data]. One statement is one commit.
// `WHERE true` is what SQLite needs for an upsert fed by a SELECT (without it
// `ON CONFLICT` parses as a join constraint).
const UPSERT_BATCH = `INSERT INTO entity_cache (entity_type, entity_id, data, fetched_at)
SELECT @entity_type, json_extract(value, '$[0]'), json_extract(value, '$[1]'), @now FROM json_each(@rows) WHERE true
ON CONFLICT (entity_type, entity_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`;

/** Entities read, merged and written per statement, with a yield before each. */
export const WRITE_CHUNK = 100;

/** @type {Promise<boolean> | null} */
let ready = null;

/** @returns {number} milliseconds a stored world/avatar may be served instead of asking VRChat */
export function freshTtlMs() {
    const configured = Number(process.env.VRCX_ENTITY_CACHE_FRESH_TTL);
    return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_FRESH_TTL_MS;
}

/** @returns {number} milliseconds a stale world/avatar may still be served when VRChat says it is gone */
export function storedTtlMs() {
    const configured = Number(process.env.VRCX_ENTITY_CACHE_TTL);
    return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_STORED_TTL_MS;
}

/**
 * @param {unknown} type
 * @returns {type is 'world' | 'avatar'}
 */
function isType(type) {
    return typeof type === 'string' && TYPES.includes(type);
}

/**
 * @param {'world' | 'avatar'} type
 * @param {unknown} id
 * @returns {id is string}
 */
function isValidId(type, id) {
    return typeof id === 'string' && ID_PATTERNS[type].test(id);
}

/** @returns {Promise<boolean>} whether the table is usable */
function ensureTable() {
    ready ??= sqliteService.executeNonQuery(CREATE_TABLE).then(
        () => true,
        (err) => {
            log.warn(`entity_cache: unavailable (${err.message})`);
            return false;
        }
    );
    return ready;
}

/**
 * @param {'world' | 'avatar'} type
 * @param {string} id
 * @returns {Promise<{ entity: any; fetchedAt: number } | null>}
 */
async function readRow(type, id) {
    if (!(await ensureTable())) {
        return null;
    }
    let found = null;
    try {
        await sqliteService.execute(
            (row) => {
                found = { entity: JSON.parse(row[0]), fetchedAt: Date.parse(row[1]) };
            },
            'SELECT data, fetched_at FROM entity_cache WHERE entity_type = @entity_type AND entity_id = @entity_id',
            { '@entity_type': type, '@entity_id': id }
        );
    } catch (err) {
        log.warn(`entity_cache: read failed for ${type} ${id}: ${err.message}`);
    }
    return found;
}

/**
 * @param {'world' | 'avatar'} type
 * @param {string[]} ids
 * @returns {Promise<Map<string, any>>} the stored entities among them; a row that no longer parses counts as absent
 */
async function readEntities(type, ids) {
    /** @type {Map<string, any>} */
    const found = new Map();
    await sqliteService.execute(
        (row) => {
            try {
                found.set(row[0], JSON.parse(row[1]));
            } catch {
                // overwritten by this write
            }
        },
        'SELECT entity_id, data FROM entity_cache WHERE entity_type = @entity_type AND entity_id IN (SELECT value FROM json_each(@ids))',
        { '@entity_type': type, '@ids': JSON.stringify(ids) }
    );
    return found;
}

/** @type {Promise<void>} */
let writeQueue = Promise.resolve();

/**
 * Persist entities, merging over what is stored: a search/list entry is a
 * subset of the full `worlds/{id}`/`avatars/{id}` object, and must not erase
 * fields only the full fetch has.
 *
 * Every SQLite call is synchronous, so this must not hold the event loop: each
 * chunk of {@link WRITE_CHUNK} entities is one read and one write statement
 * (one commit), with a real yield before it. It used to be one read and one
 * committed upsert per entity with no yield. Calls are queued so two
 * overlapping writes for one entity cannot each merge over a stale copy.
 *
 * @param {'world' | 'avatar'} type
 * @param {any[]} entities
 * @returns {Promise<void>}
 */
export function writeEntities(type, entities) {
    const run = writeQueue.then(() => persistEntities(type, entities));
    writeQueue = run.catch(() => {});
    return run;
}

/**
 * @param {'world' | 'avatar'} type
 * @param {any[]} entities
 */
async function persistEntities(type, entities) {
    if (!isType(type)) {
        return;
    }
    const valid = entities.filter((entity) => entity && isValidId(type, entity.id));
    if (valid.length === 0 || !(await ensureTable())) {
        return;
    }
    const now = new Date().toISOString();
    for (let start = 0; start < valid.length; start += WRITE_CHUNK) {
        await new Promise((resolve) => setImmediate(resolve));
        const chunk = valid.slice(start, start + WRITE_CHUNK);
        try {
            const stored = await readEntities(
                type,
                chunk.map((entity) => entity.id)
            );
            /** @type {Map<string, any>} */
            const merged = new Map();
            for (const entity of chunk) {
                const previous = merged.get(entity.id) ?? stored.get(entity.id);
                merged.set(entity.id, previous ? { ...previous, ...entity } : entity);
            }
            await sqliteService.executeNonQuery(UPSERT_BATCH, {
                '@entity_type': type,
                '@rows': JSON.stringify([...merged].map(([id, entity]) => [id, JSON.stringify(entity)])),
                '@now': now
            });
        } catch (err) {
            log.warn(`entity_cache: failed to persist ${chunk.length} ${type}s: ${err.message}`);
        }
    }
}

/**
 * Whether an API request/response pair carries worlds or avatars worth
 * storing, and the entities in it. Successful GETs and single-entity PUTs
 * qualify.
 *
 * A single entity is identified by the response id matching the path segment;
 * anything else shaped like an array is a collection endpoint (`worlds`,
 * `worlds/active`, `worlds/favorites`, `avatars`, `avatars/favorites`, …).
 * `writeEntities` drops entries whose id doesn't fit the type, so `avatars/styles`
 * (an `AvatarStyle[]`) cannot leak in.
 *
 * PUTs matter for cache-first reads: a successful `saveWorld`/`saveAvatar`
 * must update the row, or a refetch right after the mutation would answer with
 * the pre-edit copy. Sub-routes (`.../publish`, `.../select`, `.../rating`)
 * don't match, so mutations that don't return the entity itself are ignored.
 *
 * @param {{ url?: unknown; method?: unknown }} options
 * @param {number} status
 * @param {string} body
 * @returns {{ type: 'world' | 'avatar'; entities: any[] } | null}
 */
export function extractEntities(options, status, body) {
    const method = String(options?.method ?? 'GET').toUpperCase();
    if (status !== 200 || (method !== 'GET' && method !== 'PUT')) {
        return null;
    }
    let pathname;
    try {
        pathname = new URL(String(options.url)).pathname;
    } catch {
        return null;
    }
    const path = pathname.replace(/^\/api\/1/, '');
    // `/worlds`/`/avatars` and one level below. Sub-routes such as
    // `.../rating` or `.../gallery` deliberately don't match.
    const match = /^\/(worlds|avatars)(?:\/([^/]+))?$/.exec(path);
    if (!match) {
        return null;
    }
    const type = /** @type {'world' | 'avatar'} */ (match[1].slice(0, -1));
    let json;
    try {
        json = JSON.parse(body);
    } catch {
        return null;
    }
    const segment = match[2];
    if (segment && json?.id === segment) {
        return { type, entities: [json] };
    }
    return Array.isArray(json) ? { type, entities: json } : null;
}

/**
 * Called by the WebApi shim with every response. Fire-and-forget, never
 * affects the response.
 *
 * @param {Record<string, any>} options
 * @param {{ Item1: number; Item2: string }} result
 */
export function recordFromResponse(options, result) {
    try {
        const extracted = extractEntities(options, result.Item1, result.Item2);
        if (extracted) {
            writeEntities(extracted.type, extracted.entities).catch(() => {});
        }
    } catch {
        // a side channel must never break a request
    }
}

/**
 * A stored world/avatar for the clients' cache-first read: recent enough to
 * answer instead of asking VRChat.
 *
 * @param {'world' | 'avatar'} type
 * @param {string} id
 * @returns {Promise<{ entity: any; fetchedAt: number } | null>} null if unknown or older than {@link freshTtlMs}
 */
export async function getFreshEntity(type, id) {
    if (!isType(type) || !isValidId(type, id)) {
        return null;
    }
    const row = await readRow(type, id);
    return row && Date.now() - row.fetchedAt < freshTtlMs() ? row : null;
}

/**
 * A stored world/avatar for the clients' "VRChat no longer has this, show the
 * last copy we saw" fallback.
 *
 * @param {'world' | 'avatar'} type
 * @param {string} id
 * @returns {Promise<{ entity: any; fetchedAt: number } | null>} null if unknown or older than {@link storedTtlMs}
 */
export async function getStoredEntity(type, id) {
    if (!isType(type) || !isValidId(type, id)) {
        return null;
    }
    const row = await readRow(type, id);
    return row && Date.now() - row.fetchedAt < storedTtlMs() ? row : null;
}

/** Test hook. */
export function resetEntityCacheForTests() {
    ready = null;
    writeQueue = Promise.resolve();
}
