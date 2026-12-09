/**
 * `window.updateService` (fork addition), installed by
 * `src/plugins/interopApi.js`'s Electron branch — backs the server-driven
 * desktop updater (`src/stores/vrcxUpdaterFork.js`'s `checkForForkUpdate`).
 * Proxies to the server's `update` RPC target (`server/src/rpc.ts` →
 * `server/src/update-release.ts`), which is the only side that knows this
 * server's own fork version and can check GitHub for the matching release.
 *
 * Unlike `webapi-target.ts`, this has no upstream contract to match — it's
 * a new, fork-only capability, so its shape is whatever's convenient rather
 * than mirroring a `Dotnet/AppApi/**` method.
 */
import { rpcCall } from './agent-rpc.ts';

export const updateService = {
    async getUpdateInfo(
        options: { force?: boolean } = {}
    ): Promise<{ serverVersion: string; release: Record<string, any> | null }> {
        return rpcCall('update', 'getUpdateInfo', [options]);
    }
};
