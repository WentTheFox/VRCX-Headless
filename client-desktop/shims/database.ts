/**
 * Client-side replacement for `src/services/database/index.js` in headless
 * mode, chosen by `./database-dispatch.ts`. As the web client's
 * (`client-web/shims/database.ts`): the server owns `VRCX.sqlite3`, and each
 * method is what the database manifest says a client may do with it
 * (`client-web/shims/database-core.ts`); only the transport differs
 * (`./agent-rpc.ts`, through the main process).
 *
 * One `event` write is not dropped: the manifest marks it `forwardAsLine`.
 * Its rows only this desktop can know of (the crash relaunch) go to the
 * server as lines of the device channel (`../device/forward-line.ts`) and
 * resolve empty, as the other `event` writes do; the server's row is pushed
 * back like any other.
 */
import { DB_MANIFEST } from '../../shared/protocol/db-manifest.ts';
import { createRowRouter } from '../../shared/link/row-router.ts';
import { createDatabaseShim } from '../../client-web/shims/database-core.ts';
import { forwardEventLine } from '../device/forward-line.ts';
import { currentDeviceChannel } from '../device/reader.ts';
import { buildRowRouterActions, isTableFilter } from '../../client-web/shims/row-router-actions.ts';
import { clientId, rpcCall } from './agent-rpc.ts';

/** Shows the rows the server pushes; the link hands it `row` and `changed` messages. */
export const rowRouter = createRowRouter({ actions: buildRowRouterActions(), clientId: () => clientId });

export const dbVars = {
    userId: '',
    userPrefix: '',
    maxTableSize: 500,
    searchTableSize: 5000
};

async function forwardAsLine(entry) {
    // Upstream awaits it in the middle of its own flow: a full disk must not stop that flow.
    await forwardEventLine(entry, currentDeviceChannel()).catch((err) =>
        console.error('Could not store an event row for the server', err)
    );
    return undefined;
}

const forwarded = Object.fromEntries(
    Object.entries(DB_MANIFEST)
        .filter(([, entry]) => entry.forwardAsLine)
        .map(([method]) => [method, forwardAsLine])
);

const localOverrides = {
    ...forwarded,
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
