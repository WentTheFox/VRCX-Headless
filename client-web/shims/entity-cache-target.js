/**
 * Client-side `window.EntityCache`, installed by `src/plugins/interopApi.js`.
 * Two reads from the server's persistent world/avatar/group cache
 * (`server/src/entity-cache.js`, the `entitycache` RPC target):
 *
 *  - `getFresh`, a very short window, backs the cache-first read in
 *    `src/api/world.ts`/`avatar.ts` — answer without asking VRChat.
 *  - `get`, the long window, keeps rendering a world or avatar VRChat now
 *    answers 403/404 for.
 *
 * Never throws: a failed lookup is just a cache miss, and the caller falls
 * back to the API.
 */
import { rpcCall } from './rpc-client.js';

export const entityCacheTarget = {
    /**
     * @param {'world' | 'avatar' | 'group'} type
     * @param {string} id
     * @returns {Promise<{ entity: any; fetchedAt: number } | null>}
     */
    async getFresh(type, id) {
        try {
            return await rpcCall('entitycache', 'getFresh', [type, id]);
        } catch {
            return null;
        }
    },

    /**
     * @param {'world' | 'avatar' | 'group'} type
     * @param {string} id
     * @returns {Promise<{ entity: any; fetchedAt: number } | null>}
     */
    async get(type, id) {
        try {
            return await rpcCall('entitycache', 'get', [type, id]);
        } catch {
            return null;
        }
    }
};
