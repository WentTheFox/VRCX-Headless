/**
 * Client-side replacement for `src/services/config.js` aliased in under
 * `PLATFORM=web`: the shared repository (`config-repository.ts`) over this
 * page's RPC transport.
 */
import { SharedClientConfigRepository } from './config-repository.ts';
import { rpcCall } from './rpc-client.ts';

export type { CachedConfigRead } from './config-repository.ts';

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
