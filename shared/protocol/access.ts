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
import { asText } from './text.ts';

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

/**
 * Keys a client writes in the ordinary course of upstream's code but must not
 * change: the schema version (written after a client-side migration, which the
 * server refuses) and the primary-password flag (the server cannot prompt for
 * one, so it reads as off). Upstream writes the flag without awaiting it, so
 * an error reply would surface as an unhandled rejection: the write is
 * answered ok and dropped instead.
 */
export const IGNORED_CONFIG_WRITE_KEYS: readonly string[] = ['VRCX_databaseVersion', 'enablePrimaryPassword'];

/**
 * Keys only the server writes, matched by lowercased prefix: the friend-log
 * set-up marker, the friend-order marker, the friend-number counter and the
 * saved group list the `groupChange` rows are derived against. A client that
 * signed in first could otherwise mark set-up done that the server never did,
 * or move a baseline; a stale client's own increment of the counter could give
 * two friends the same number. Clients still read them; their writes are
 * answered ok and dropped.
 */
export const SERVER_WRITTEN_CONFIG_PREFIXES: readonly string[] = [
    'friendloginit_',
    'vrcx_laststoretime_',
    'vrcx_currentusergroups_',
    'vrcx_friendnumber_'
];

/**
 * The game state a desktop's session writes, which the server writes from
 * the desktop's device channel, stamped with the desktop's own times: the
 * last session's length and end, and whether the game ran without VR. The
 * desktop's upstream flow still writes them at its own clock a moment apart;
 * those writes are answered ok and dropped, so the stored values are the
 * server's.
 */
export const SERVER_WRITTEN_GAME_STATE_KEYS: readonly string[] = [
    'isGameNoVR',
    'VRCX_lastGameSessionMs',
    'VRCX_lastGameOfflineAt'
];

const IGNORED_WRITES = new Set(IGNORED_CONFIG_WRITE_KEYS.map((key) => key.toLowerCase()));
const SERVER_WRITTEN_GAME_STATE = new Set(SERVER_WRITTEN_GAME_STATE_KEYS.map((key) => key.toLowerCase()));

export function isServerWrittenKey(key: unknown): boolean {
    const normalized = asText(key).toLowerCase();
    return (
        SERVER_WRITTEN_GAME_STATE.has(normalized) ||
        SERVER_WRITTEN_CONFIG_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    );
}

/**
 * Whether the server answers a client's write of `key` ok and stores nothing.
 * The server applies it, and the client shims read it so as not to cache a
 * value the server never stored.
 */
export function isIgnoredConfigWrite(key: unknown): boolean {
    return IGNORED_WRITES.has(asText(key).toLowerCase()) || isServerWrittenKey(key);
}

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
