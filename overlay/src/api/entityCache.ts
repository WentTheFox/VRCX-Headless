// Fork-owned (no upstream counterpart). Backs the world/avatar cache
// (`server/src/entity-cache.js`, the `entitycache` RPC target) from the client:
//
//  - `getFreshEntity` is the cache-first read in `world.ts`/`avatar.ts`: a
//    world/avatar the server saw within `VRCX_ENTITY_CACHE_FRESH_TTL` (a very
//    short window, one minute by default) is answered without asking VRChat.
//  - `getStoredEntity` is the fallback for when VRChat says the entity is gone
//    (deleted/private): the last copy the server saw, kept with no expiry.
//
// Unlike `userCache.ts` both reads live in the API functions themselves, so
// every caller (dialogs, `queryRequest` resources, favourites) shares them.
// `{ force: true }` skips `getFreshEntity` and asks VRChat, for explicit
// refreshes; the `getStoredEntity` fallback still applies if that fails with
// the entity gone.
import type { Json } from '../types/vrcx';

// Groups use only `getStoredEntity` (see `group.ts`).
export type EntityType = 'world' | 'avatar' | 'group';

// `backfilled`: rebuilt from the server's history, not saved from VRChat.
export type StoredEntity = { entity: Json<any>; fetchedAt: number; backfilled?: boolean };

/**
 * Flags on a world/avatar/group VRChat answered for, clearing any left by an
 * earlier unavailable answer (`applyWorld`/`applyAvatar`/`applyGroup` merge
 * into the cached ref).
 */
export const LIVE_ENTITY_FLAGS = Object.freeze({ $unavailable: false, $rebuiltFromHistory: false });

/**
 * The JSON for an entity VRChat says is gone, built from its stored copy:
 * flagged `$unavailable` (and `$rebuiltFromHistory` when the copy was rebuilt
 * from the server's history) so the dialogs can say so
 * (`components/dialogs/UnavailableEntityNotice.vue`).
 *
 * @param stored
 */
export function unavailableEntityJson(stored: StoredEntity): Json<any> {
    return {
        ...stored.entity,
        $lastFetch: stored.fetchedAt,
        $unavailable: true,
        $rebuiltFromHistory: Boolean(stored.backfilled)
    };
}

/**
 * @param method `getFresh` (short window) or `get` (long window)
 * @param type
 * @param id
 */
async function lookup(method: 'getFresh' | 'get', type: EntityType, id: string): Promise<StoredEntity | null> {
    const cache = (globalThis as any).EntityCache;
    if (!cache?.[method]) {
        return null;
    }
    try {
        const stored = await cache[method](type, id);
        if (stored?.entity?.id !== id) {
            return null;
        }
        return { entity: stored.entity, fetchedAt: stored.fetchedAt, backfilled: Boolean(stored.backfilled) };
    } catch {
        // a cache miss, not an error
        return null;
    }
}

/**
 * A recent stored world/avatar, or null when the platform has no cache, the
 * entry is unknown/older than the fresh window, or the RPC failed. Never
 * throws.
 *
 * `window.EntityCache` is installed per platform by `src/plugins/interopApi.js`
 * (clients) and `server/src/webapi-init.js` (server).
 *
 * @param type
 * @param id
 */
export function getFreshEntity(type: EntityType, id: string): Promise<StoredEntity | null> {
    return lookup('getFresh', type, id);
}

/**
 * Any stored world/avatar still within the long fallback window. Same null /
 * never-throw contract as {@link getFreshEntity}.
 *
 * @param type
 * @param id
 */
export function getStoredEntity(type: EntityType, id: string): Promise<StoredEntity | null> {
    return lookup('get', type, id);
}

/**
 * VRChat's "this world/avatar is gone" answers. `403`/`404` are a private or
 * deleted entity; `-1` is both a transport failure and, importantly, what
 * `src/services/request.js` throws for a repeat GET it recently saw 403/404
 * for (`failedGetRequests`' 15-minute bail), so without it the fallback would
 * only work for the first attempt.
 *
 * @param err
 */
export function isUnavailableEntityError(err: unknown): boolean {
    const status = (err as { status?: unknown } | null)?.status;
    return status === 403 || status === 404 || status === -1;
}
