/**
 * The client's `database` (upstream's `src/services/database/index.js`), for
 * the web and desktop clients alike, driven by the database manifest
 * (`shared/protocol/db-manifest.ts`). Each client gives it its RPC transport.
 *
 * - `read`, `user` and `maintenance` methods are RPCs.
 * - `event` methods, the rows VRChat's events cause, send nothing: the server commits those rows and pushes them
 *   (`shared/link/row-router.ts`). The call resolves to the method's empty value, still a promise, since callers chain
 *   on it. By-argument methods apply the manifest's rule, which the server applies again.
 * - `server` methods (migrations, raw transactions) reject: the server has run them before any client connects.
 *
 * The row router hears of every table lookup, so it can hold the pushes that
 * race their replies.
 */
import { LOOKUP_GROUPS, type RowGroup, type RowRouter } from '../../shared/link/row-router.ts';
import { classifyDbCall, dbManifestEntry, emptyDbValue } from '../../shared/protocol/db-manifest.ts';

/**
 * The filter argument of a lookup: the table loaders pass their store's own
 * filter array, which is how a lookup that fills the table is told from the
 * other readers (the wrist feed, the dashboard's game-log widget, the
 * location coordinator), whose replies say nothing about what the table shows.
 */
export function lookupFilterArgument(method: string, args: readonly unknown[]): unknown {
    return method.startsWith('search') ? args[1] : args[0];
}

/**
 * Whether `filter` is the filter array of `group`'s table, as its store holds it now; a promise while the stores
 * that can tell are still loading.
 */
export type IsTableFilter = (group: RowGroup, filter: unknown) => boolean | Promise<boolean>;

export type DbRpcCall = (target: 'db', method: string, args: unknown[]) => Promise<any>;

export type ShimRouter = Pick<RowRouter, 'lookupStarted' | 'lookupSettled' | 'noteDropped'>;

export function createDatabaseShim<T extends object>({
    rpcCall,
    router,
    isTableFilter,
    overrides
}: {
    rpcCall: DbRpcCall;
    router: ShimRouter;
    /** Tells the tables' own loaders (the two stores' and `table-reload.ts`) from other lookups. */
    isTableFilter: IsTableFilter;
    /** Methods the client answers itself, looked up first. */
    overrides: T;
}): T & Record<string, (...args: any[]) => Promise<any>> {
    function method(name: string) {
        const entry = dbManifestEntry(name);
        const group = Object.hasOwn(LOOKUP_GROUPS, name) ? LOOKUP_GROUPS[name] : undefined;
        if (group) {
            const lookup = (isTable: boolean, args: unknown[]) => {
                if (!isTable) {
                    return rpcCall('db', name, args);
                }
                router.lookupStarted(group);
                return rpcCall('db', name, args).then(
                    (rows) => {
                        router.lookupSettled(group, rows);
                        return rows;
                    },
                    (err) => {
                        router.lookupSettled(group, null);
                        throw err;
                    }
                );
            };
            return (...args: unknown[]) => {
                const isTable = isTableFilter(group, lookupFilterArgument(name, args));
                // Kept synchronous once the answer is known, so the router hears of the lookup before it is sent.
                return typeof isTable === 'boolean'
                    ? lookup(isTable, args)
                    : isTable.then((known) => lookup(known, args));
            };
        }
        switch (entry?.class) {
            case 'event':
                return (...args: unknown[]) => {
                    if (entry.set) {
                        router.noteDropped(entry.set, args[0]);
                    }
                    return Promise.resolve(emptyDbValue(name));
                };
            case 'server':
                return () => Promise.reject(new Error(`database.${name} is run by the server only`));
            case 'byArgument':
                return (...args: unknown[]) => {
                    const decision = classifyDbCall(name, args);
                    if (decision === 'drop') {
                        return Promise.resolve(emptyDbValue(name));
                    }
                    if (decision === 'refuse') {
                        return Promise.reject(new Error(`database.${name}: a client may not make this call`));
                    }
                    return rpcCall('db', name, args);
                };
            default:
                break;
        }
        return (...args: unknown[]) => rpcCall('db', name, args);
    }

    return new Proxy(overrides, {
        get(target, prop) {
            if (typeof prop !== 'string') {
                return undefined;
            }
            if (prop in target) {
                return (target as Record<string, unknown>)[prop];
            }
            return method(prop);
        }
    }) as T & Record<string, (...args: any[]) => Promise<any>>;
}
