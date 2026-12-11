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
 *
 * Once the link has stopped for a version mismatch it refuses every RPC, so
 * an app older than its server asks the main process instead, which reads
 * the server's unauthenticated `/api/update-info` (without `force`: that
 * route answers from the server's cache).
 */
import { rpcCall, rpcLinkState } from './agent-rpc.ts';

export const updateService = {
    async getUpdateInfo(
        options: { force?: boolean } = {}
    ): Promise<{ serverVersion: string; release: Record<string, any> | null }> {
        if (rpcLinkState() === 'versionMismatch') {
            const reply = await window.vrcxDesktopAgent.getServerUpdateInfo();
            if (!reply?.ok) {
                throw new Error(`Could not read the VRCX server's update info: ${reply?.error ?? 'no answer'}`);
            }
            return reply.result;
        }
        return rpcCall('update', 'getUpdateInfo', [options]);
    }
};
