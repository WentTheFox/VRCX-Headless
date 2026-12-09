/**
 * `entity_cache`: a persistent copy of the worlds, avatars and groups VRChat
 * has shown this server, so one that later becomes unavailable (deleted, made
 * private or delisted) can still be rendered from its last known data.
 *
 * Groups (added 2026-12-08) only use the stored fallback: `src/api/group.ts`
 * never answers from the fresh window, because a group carries the current
 * user's own membership and roles, which change when they join or leave.
 *
 * Companion to `user-cache.js`, and deliberately the same shape:
 *
 * - **Writes** happen at the one choke point every VRChat response passes through, the WebApi shim
 *   ({@link recordFromResponse}): `GET worlds/{id}`, the `worlds`, `worlds/active`, `worlds/recent` and
 *   `worlds/favorites` lists, the matching `avatars/{id}`/`avatars`/`avatars/favorites` endpoints, and a single-entity
 *   `PUT` (so `saveWorld`/`saveAvatar` update the row the cache-first read would otherwise answer from). That covers
 *   fetches made by the server's own stores and by clients proxying through `/api/rpc`, without touching a single
 *   upstream call site.
 * - **Reads** go through {@link getFreshEntity} (cache-first, very short window) and {@link getStoredEntity} (last-known
 *   fallback), both exposed to clients as the `entitycache` RPC target (`window.EntityCache`).
 *
 * Two different reads, for two different jobs:
 *
 * - **Fresh** (`VRCX_ENTITY_CACHE_FRESH_TTL`, default 60 s): the client may answer straight from this table instead of
 *   asking VRChat, so repeated lookups of the same world/avatar in a short span (dialog reopened, two clients, instance
 *   refreshes) cost nothing. Kept short so it cannot hide a real change for long.
 * - **Stored** (no expiry): used only when VRChat says the entity is gone (`403`/`404`, or the `-1` its own
 *   recent-failure bail produces). A deleted entity will never produce a fresher answer, so the latest copy is kept and
 *   served for as long as the row exists. (It had a 30-day `VRCX_ENTITY_CACHE_TTL` until 2026-12-08.)
 *
 * Rows written by `entity-cache-backfill.js` from past notifications and logs
 * carry `$backfilled: true`: they are partial (an id, a name, maybe an image)
 * and are never served by the fresh read. A real VRChat response for the same
 * entity clears the flag ({@link writeEntities}).
 *
 * Server-owned and additive, like `discord_ids` and `public_user_cache`:
 * created here, not in upstream's `database/index.js`, and ignored by the
 * desktop app.
 */
import sqliteService from '../../vrcx/src/services/sqlite.js';
import { createJsonCacheWriter } from './json-cache-writer.js';
import { log } from './log.js';

export { WRITE_CHUNK } from './json-cache-writer.js';

const TYPES = Object.freeze(['world', 'avatar', 'group']);

const ID_PATTERNS = Object.freeze({
    world: /^wrld_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    avatar: /^avtr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    group: /^grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
});

const DEFAULT_FRESH_TTL_MS = 60 * 1000;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS entity_cache (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    data TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id)
)`;
/** @type {Promise<boolean> | null} */
let ready = null;

/** @returns {number} Milliseconds a stored world/avatar may be served instead of asking VRChat */
export function freshTtlMs() {
    const configured = Number(process.env.VRCX_ENTITY_CACHE_FRESH_TTL);
    return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_FRESH_TTL_MS;
}

/**
 * @param {unknown} type
 * @returns {type is 'world' | 'avatar' | 'group'}
 */
export function isType(type) {
    return typeof type === 'string' && TYPES.includes(type);
}

/**
 * @param {'world' | 'avatar' | 'group'} type
 * @param {unknown} id
 * @returns {id is string}
 */
export function isValidId(type, id) {
    return typeof id === 'string' && ID_PATTERNS[type].test(id);
}

/** @returns {Promise<boolean>} Whether the table is usable */
export function ensureTable() {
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
 * @param {'world' | 'avatar' | 'group'} type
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

const writer = createJsonCacheWriter({
    table: 'entity_cache',
    idColumn: 'entity_id',
    scopeColumn: 'entity_type',
    ensureTable
});

/**
 * Persist entities, merging over what is stored: a search/list entry is a
 * subset of the full `worlds/{id}`/`avatars/{id}` object, and must not erase
 * fields only the full fetch has. Batched, queued and off the event loop: see
 * `json-cache-writer.js`.
 *
 * @param {'world' | 'avatar' | 'group'} type
 * @param {any[]} entities
 * @returns {Promise<void>}
 */
export function writeEntities(type, entities) {
    if (!isType(type)) {
        return Promise.resolve();
    }
    return writer.write(
        entities
            .filter((entity) => entity && isValidId(type, entity.id))
            // A real response replaces a backfilled row's partial data. The
            // writer merges over the stored object, and `undefined` is dropped
            // when it is serialized, so this clears the flag.
            .map((entity) => ({ ...entity, $backfilled: undefined })),
        type
    );
}

/**
 * Whether an API request/response pair carries worlds or avatars worth
 * storing, and the entities in it. Successful GETs and single-entity PUTs
 * qualify.
 *
 * A single entity is identified by the response id matching the path segment;
 * anything else shaped like an array is a collection endpoint (`worlds`,
 * `worlds/active`, `worlds/favorites`, `avatars`, `avatars/favorites`, the
 * `groups` search, …). `users/{id}/groups` is a different path and shape
 * (memberships) and is not matched.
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
 * @returns {{ type: 'world' | 'avatar' | 'group'; entities: any[] } | null}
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
    // `/worlds`/`/avatars`/`/groups` and one level below. Sub-routes such as
    // `.../rating`, `.../gallery` or `.../posts` deliberately don't match.
    const match = /^\/(worlds|avatars|groups)(?:\/([^/]+))?$/.exec(path);
    if (!match) {
        return null;
    }
    const type = /** @type {'world' | 'avatar' | 'group'} */ (match[1].slice(0, -1));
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
 * @param {'world' | 'avatar' | 'group'} type
 * @param {string} id
 * @returns {Promise<{ entity: any; fetchedAt: number } | null>} Null if unknown or older than {@link freshTtlMs}
 */
export async function getFreshEntity(type, id) {
    if (!isType(type) || !isValidId(type, id)) {
        return null;
    }
    const row = await readRow(type, id);
    return row && !row.entity?.$backfilled && Date.now() - row.fetchedAt < freshTtlMs() ? row : null;
}

/**
 * A stored world/avatar for the clients' "VRChat no longer has this, show the
 * last copy we saw" fallback. `backfilled` says the copy was rebuilt from the
 * database's history (game log, friends' locations, notifications) rather than
 * saved from a VRChat response, so the client can warn that details may be
 * missing.
 *
 * @param {'world' | 'avatar' | 'group'} type
 * @param {string} id
 * @returns {Promise<{ entity: any; fetchedAt: number; backfilled: boolean } | null>} Null if unknown; never expires
 */
export async function getStoredEntity(type, id) {
    if (!isType(type) || !isValidId(type, id)) {
        return null;
    }
    const row = await readRow(type, id);
    if (!row) {
        return null;
    }
    const { $backfilled: backfilled, ...entity } = row.entity ?? {};
    return { entity, fetchedAt: row.fetchedAt, backfilled: Boolean(backfilled) };
}

/** Test hook. */
export function resetEntityCacheForTests() {
    ready = null;
    writer.reset();
}
