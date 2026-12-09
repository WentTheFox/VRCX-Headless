/**
 * Client-side `window.UserCache`, installed by `src/plugins/interopApi.js`.
 * Asks the server's persistent user cache (`server/src/user-cache.ts`, the
 * `usercache` RPC target) whether it already knows a user, so the app can skip
 * a VRChat API call. Used only by `src/api/queryRequest.ts`'s `user` resource.
 *
 * Never throws: a failed lookup is just a cache miss, and the caller falls
 * back to the API.
 */
import { rpcCall } from './rpc-client.ts';

export const userCacheTarget = {
    async get(userId: string): Promise<{ user: any; fetchedAt: number } | null> {
        try {
            return await rpcCall('usercache', 'get', [userId]);
        } catch {
            return null;
        }
    }
};
