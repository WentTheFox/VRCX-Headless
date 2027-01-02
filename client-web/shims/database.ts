/**
 * Client-side replacement for `src/services/database/index.js`, aliased in
 * under `PLATFORM=web` (`src/vite.config.mjs`). A browser has no SQLite: the
 * server owns `VRCX.sqlite3`, and each method is what the database manifest
 * says a client may do with it (`./database-core.ts`): an RPC, or for the
 * rows the server alone commits, an empty value while the server pushes the
 * row to the Feed and Game Log through the row router.
 *
 * Aliasing the barrel (rather than `sqlite.js` itself) also keeps every
 * `database/*.js` submodule (`feed.js`, `gameLog.js`, …) out of the client
 * bundle: they are only reachable through this file.
 *
 * `dbVars` has no server round trip: it's small, and the only two real
 * readers outside this module (`src/stores/notification/index.js:1189`,
 * `src/stores/vrcx.js:224`) just want upstream's own defaults.
 */
import { createRowRouter } from '../../shared/link/row-router.ts';
import { createDatabaseShim } from './database-core.ts';
import { buildRowRouterActions, isTableFilter } from './row-router-actions.ts';
import { clientId, rpcCall } from './rpc-client.ts';

/** Shows the rows the server pushes; the link hands it `row` and `changed` messages. */
export const rowRouter = createRowRouter({ actions: buildRowRouterActions(), clientId: () => clientId });

export const dbVars = {
    userId: '',
    userPrefix: '',
    maxTableSize: 500,
    searchTableSize: 5000
};

const localOverrides = {
    setMaxTableSize(limit) {
        dbVars.maxTableSize = limit;
        rpcCall('db', 'setMaxTableSize', [limit]).catch((err) => console.error('setMaxTableSize RPC failed', err));
    },
    setSearchTableSize(limit) {
        dbVars.searchTableSize = limit;
        rpcCall('db', 'setSearchTableSize', [limit]).catch((err) =>
            console.error('setSearchTableSize RPC failed', err)
        );
    }
};

export const database = createDatabaseShim({ rpcCall, router: rowRouter, isTableFilter, overrides: localOverrides });
