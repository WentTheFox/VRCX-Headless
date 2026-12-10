/**
 * Which methods a client may call on each RPC target. Plain data, so the
 * request schema (`rpc.ts`) and the server's enforcement
 * (`server/src/rpc-access.ts`) read the same arrays and cannot drift.
 *
 * The `db` target's list comes from the database manifest (`db-manifest.ts`)
 * and only the server reads it: the request schema takes any `db` method name,
 * so a client naming one the manifest lacks gets the server's own error.
 */
import { DB_MANIFEST } from './db-manifest.ts';

/**
 * The facade methods a client may call: every class but `server` and
 * `event`, whose rows the server alone commits. A by-argument method is
 * listed; its rule then decides each call.
 */
export const DB_CLIENT_METHODS: readonly string[] = Object.freeze(
    Object.entries(DB_MANIFEST)
        .filter(([, entry]) => entry.class !== 'event' && entry.class !== 'server')
        .map(([method]) => method)
);

export const WEBAPI_METHODS = ['Execute'] as const;

export const CONFIG_GETTERS = ['getString', 'getBool', 'getInt', 'getFloat', 'getObject', 'getArray'] as const;
export const CONFIG_SETTERS = ['setString', 'setBool', 'setInt', 'setFloat', 'setObject', 'setArray'] as const;
/** `snapshot`, with no arguments: every key a client may read, with its version, in one reply. */
export const CONFIG_METHODS = ['init', 'remove', 'snapshot', ...CONFIG_GETTERS, ...CONFIG_SETTERS] as const;
/** The `config` calls that only read: the server keeps no record of them, and the link reports no lost change. */
export const CONFIG_READS: readonly string[] = ['snapshot', ...CONFIG_GETTERS];

export const UPDATE_METHODS = ['getUpdateInfo'] as const;
export const USERCACHE_METHODS = ['get'] as const;
export const ENTITYCACHE_METHODS = ['get', 'getFresh'] as const;
export const APIKEYS_METHODS = ['list', 'create', 'revoke'] as const;
/** The temporary auto-accept list the server holds. */
export const TEMP_AUTO_ACCEPT_METHODS = ['get', 'setEnabled', 'setUserIds'] as const;

/** Asks the server what became of an earlier request; served once requests are recorded. */
export const REQUEST_METHODS = ['status'] as const;

/** `db` methods that may run longer than any timeout, so the link sends them with none. */
export const DB_MAINTENANCE_METHODS: readonly string[] = ['vacuum', 'optimize'];
