/**
 * Desktop-client twin of `client-web/shims/temp-auto-accept.ts`: the list
 * the server holds, over the Electron renderer's RPC channel.
 */
import { createServerTempAutoAccept } from '../../client-web/shims/temp-auto-accept-core.ts';
import { rpcCall } from './agent-rpc.ts';

export const serverTempAutoAccept = createServerTempAutoAccept((method, args) =>
    rpcCall('tempAutoAccept', method, args)
);
