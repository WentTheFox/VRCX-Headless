/**
 * Client-side `window.EntityCache`, installed by `src/plugins/interopApi.js`.
 * Two reads from the server's persistent world/avatar/group cache
 * (`server/src/entity-cache.ts`, the `entitycache` RPC target):
 *
 * - `getFresh`, a very short window, backs the cache-first read in `src/api/world.ts`/`avatar.ts` — answer without asking
 *   VRChat.
 * - `get`, the long window, keeps rendering a world or avatar VRChat now answers 403/404 for.
 *
 * Never throws: a failed lookup is just a cache miss, and the caller falls
 * back to the API.
 */
import { rpcCall } from './rpc-client.ts';

export const entityCacheTarget = {
    async getFresh(type: 'world' | 'avatar' | 'group', id: string): Promise<{ entity: any; fetchedAt: number } | null> {
        try {
            return await rpcCall('entitycache', 'getFresh', [type, id]);
        } catch {
            return null;
        }
    },

    async get(type: 'world' | 'avatar' | 'group', id: string): Promise<{ entity: any; fetchedAt: number } | null> {
        try {
            return await rpcCall('entitycache', 'get', [type, id]);
        } catch {
            return null;
        }
    }
};
