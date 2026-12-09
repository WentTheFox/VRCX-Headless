/**
 * Desktop-client twin of `client-web/shims/entity-cache-target.ts`: same
 * `window.EntityCache` contract over the Electron renderer's RPC channel.
 */
import { rpcCall } from './agent-rpc.ts';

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
