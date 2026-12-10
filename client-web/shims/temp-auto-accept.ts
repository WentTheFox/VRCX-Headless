/**
 * The web client's `src/shared/utils/tempAutoAccept.js`: the list the server
 * holds, over the web client's RPC (`./temp-auto-accept-core.ts`).
 */
import { createServerTempAutoAccept } from './temp-auto-accept-core.ts';
import { rpcCall } from './rpc-client.ts';

export const serverTempAutoAccept = createServerTempAutoAccept((method, args) =>
    rpcCall('tempAutoAccept', method, args)
);

export const {
    tempAutoAcceptEnabled,
    tempAutoAcceptUserIds,
    isTempAutoAcceptSender,
    setTempAutoAcceptEnabled,
    setTempAutoAcceptUserIds,
    restoreTempAutoAccept
} = serverTempAutoAccept;
