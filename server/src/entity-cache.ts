/**
 * `entity_cache`: a persistent copy of the worlds, avatars and groups VRChat
 * has shown this server, so one that later becomes unavailable (deleted, made
 * private or delisted) can still be rendered from its last known data.
 *
 * Groups (added 2026-12-08) only use the stored fallback: `src/api/group.ts`
 * never answers from the fresh window, because a group carries the current
 * user's own membership and roles, which change when they join or leave.
 *
 * Companion to `user-cache.ts`, and deliberately the same shape:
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
 * Rows written by `entity-cache-backfill.ts` from past notifications and logs
 * carry `$backfilled: true`: they are partial (an id, a name, maybe an image)
 * and are never served by the fresh read. A real VRChat response for the same
 * entity clears the flag ({@link writeEntities}).
 *
 * Server-owned and additive, like `discord_ids` and `public_user_cache`:
 * created here, not in upstream's `database/index.js`, and ignored by the
 * desktop app.
 */
import sqliteService from '../../vrcx-patched/src/services/sqlite.js';
import { createJsonCacheWriter } from './json-cache-writer.ts';
import { log } from './log.ts';
import { asText } from '../../shared/protocol/text.ts';

export { WRITE_CHUNK } from './json-cache-writer.ts';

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
let ready: Promise<boolean> | null = null;

/** @returns Milliseconds a stored world/avatar may be served instead of asking VRChat */
export function freshTtlMs(): number {
    const configured = Number(process.env.VRCX_ENTITY_CACHE_FRESH_TTL);
    return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_FRESH_TTL_MS;
}

export function isType(type: unknown): type is 'world' | 'avatar' | 'group' {
    return typeof type === 'string' && TYPES.includes(type);
}

export function isValidId(type: 'world' | 'avatar' | 'group', id: unknown): id is string {
    return typeof id === 'string' && ID_PATTERNS[type].test(id);
}

/** @returns Whether the table is usable */
export function ensureTable(): Promise<boolean> {
    ready ??= sqliteService.executeNonQuery(CREATE_TABLE).then(
        () => true,
        (err) => {
            log.warn(`entity_cache: unavailable (${err.message})`);
            return false;
        }
    );
    return ready;
}

async function readRow(
    type: 'world' | 'avatar' | 'group',
    id: string
): Promise<{ entity: any; fetchedAt: number } | null> {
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
 * `json-cache-writer.ts`.
 */
export function writeEntities(type: 'world' | 'avatar' | 'group', entities: any[]): Promise<void> {
    if (!isType(type)) {
        return Promise.resolve();
    }
    return writer.write(
        entities
            .filter((entity) => entity && isValidId(type, entity.id))
            // A real response replaces a backfilled row's partial data. The
            // writer merges over the stored object, and `undefined` is dropped
            // when it is serialized, so this clears the flag. A copy, because
            // the entity objects belong to the response upstream also reads.
            // oxlint-disable-next-line oxc/no-map-spread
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
 */
export function extractEntities(
    options: { url?: unknown; method?: unknown },
    status: number,
    body: string
): { type: 'world' | 'avatar' | 'group'; entities: any[] } | null {
    const method = asText(options?.method ?? 'GET').toUpperCase();
    if (status !== 200 || (method !== 'GET' && method !== 'PUT')) {
        return null;
    }
    let pathname;
    try {
        pathname = new URL(asText(options.url)).pathname;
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
    const type = match[1].slice(0, -1) as 'world' | 'avatar' | 'group';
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
 * Called by the WebApi shim with every response that came from the VRChat
 * API origin on every hop, with `options.url` the URL actually fetched; it
 * never sees another host's. Fire-and-forget, never affects the response.
 */
export function recordFromResponse(options: Record<string, any>, result: { Item1: number; Item2: string }) {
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
 * @returns Null if unknown or older than {@link freshTtlMs}
 */
export async function getFreshEntity(
    type: 'world' | 'avatar' | 'group',
    id: string
): Promise<{ entity: any; fetchedAt: number } | null> {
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
 * @returns Null if unknown; never expires
 */
export async function getStoredEntity(
    type: 'world' | 'avatar' | 'group',
    id: string
): Promise<{ entity: any; fetchedAt: number; backfilled: boolean } | null> {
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
