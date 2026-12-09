/**
 * Desktop-client twin of `client-web/shims/user-cache-target.ts`: same
 * `window.UserCache` contract over the Electron renderer's RPC channel.
 */
import { rpcCall } from './agent-rpc.ts';

export const userCacheTarget = {
    async get(userId: string): Promise<{ user: any; fetchedAt: number } | null> {
        try {
            return await rpcCall('usercache', 'get', [userId]);
        } catch {
            return null;
        }
    }
};
