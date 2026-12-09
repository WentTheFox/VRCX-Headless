/**
 * Client-side replacement for `src/services/config.js` aliased in for the
 * Electron/Linux build: the same repository as the web client's
 * (`client-web/shims/config-repository.ts`), over the desktop's RPC
 * transport (`./agent-rpc.ts`).
 */
import { SharedClientConfigRepository } from '../../client-web/shims/config-repository.ts';
import { rpcCall } from './agent-rpc.ts';

export type { CachedConfigRead } from '../../client-web/shims/config-repository.ts';

class ClientConfigRepository extends SharedClientConfigRepository {
    constructor() {
        super((method, args, extra) =>
            extra === undefined ? rpcCall('config', method, args) : rpcCall('config', method, args, extra)
        );
    }
}

const configRepository = new ClientConfigRepository();
export default configRepository;
export { ClientConfigRepository };
