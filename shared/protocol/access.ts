/**
 * Which methods a client may call on each RPC target. Plain data with no
 * imports, so the request schema (`rpc.ts`) and the server's enforcement
 * (`server/src/rpc-access.ts`) read the same arrays and cannot drift.
 *
 * The `db` target has no list here yet: every facade method is callable
 * except the ones `server/src/rpc-db-policy.ts` keeps for the server, until
 * each database method is classed by who may call it.
 */

export const WEBAPI_METHODS = ['Execute'] as const;

export const CONFIG_GETTERS = ['getString', 'getBool', 'getInt', 'getFloat', 'getObject', 'getArray'] as const;
export const CONFIG_SETTERS = ['setString', 'setBool', 'setInt', 'setFloat', 'setObject', 'setArray'] as const;
export const CONFIG_METHODS = ['init', 'remove', ...CONFIG_GETTERS, ...CONFIG_SETTERS] as const;

export const UPDATE_METHODS = ['getUpdateInfo'] as const;
export const USERCACHE_METHODS = ['get'] as const;
export const ENTITYCACHE_METHODS = ['get', 'getFresh'] as const;
export const APIKEYS_METHODS = ['list', 'create', 'revoke'] as const;

/** Asks the server what became of an earlier request; served once requests are recorded. */
export const REQUEST_METHODS = ['status'] as const;

/** Prefixes of the `db` methods that only read: the server records none of them, and the link keeps no id for them. */
export const DB_READ_PREFIXES: readonly string[] = ['get', 'lookup', 'search', 'has'];

/** `db` methods that may run longer than any timeout, so the link sends them with none. */
export const DB_MAINTENANCE_METHODS: readonly string[] = ['vacuum', 'optimize'];
