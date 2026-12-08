/**
 * Desktop-client twin of `client-web/shims/entity-cache-target.js`: same
 * `window.EntityCache` contract over the Electron renderer's RPC channel.
 */
import { rpcCall } from './agent-rpc.js';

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
