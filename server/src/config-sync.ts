/**
 * Settings sync between clients. A config write that changes the stored value
 * is published on `/api/sync` as a `config` message once it has committed
 * (`db/config-versions.ts`), so a second browser tab or desktop app sees the
 * change. The message names the writer by the `X-Vrcx-Client` header on its
 * RPC call, the same id its sync connection gives, so the writer skips it.
 *
 * A client's write is published for every key a client may write. A write the
 * server makes itself is published only for a key on {@link PUBLISH_ALLOW_LIST}:
 * the settings table and the few other keys clients read. A message never
 * carries what a client could not read: server-only keys are never published,
 * and a saved-login change is sent without its value, so clients re-read it.
 */

import { SETTINGS_KEYS } from '../../shared/protocol/settings-keys.ts';
import { isServerOnlyKey, normalizeConfigKey, readConfigForClient } from './rpc-access.ts';

/**
 * Keys every client rewrites on its own, as a cache derived from VRChat data
 * (the user's group list, saved after each refresh). Relaying them would make
 * every other window ask for a reload over a value it is about to compute itself.
 */
const DERIVED_KEYS: readonly string[] = ['VRCX_currentUserGroups_*'];

/** Its value holds passwords, so clients re-read it rather than receive it. */
const SAVED_CREDENTIALS_KEY = normalizeConfigKey('savedCredentials');

/** Past this size the value is left out and clients re-read the key instead. */
const MAX_INLINE_VALUE_BYTES = 64 * 1024;

/**
 * Keys that are not settings but that clients read, which the server writes
 * in its own flows (the game state, the friend numbering, its checks). A key
 * ending in `*` covers every key with that prefix.
 */
export const PUBLISHED_SERVER_KEYS: readonly string[] = [
    'isGameNoVR',
    'VRCX_lastGameSessionMs',
    'VRCX_lastGameOfflineAt',
    'VRCX_friendNumber_*',
    'VRCX_lastStoreTime_*',
    'VRCX_failedFreeListingIds_*',
    'VRCX_lastAvatarCleanupDate_*',
    'VRCX_hideYoutubeBotErrorPrompt',
    'VRCX_databaseVersion'
];

/** The keys whose server-made writes are published: the settings table and {@link PUBLISHED_SERVER_KEYS}. */
export const PUBLISH_ALLOW_LIST: readonly string[] = [...SETTINGS_KEYS.map((row) => row.key), ...PUBLISHED_SERVER_KEYS];

/** Whether `key` is on `list`, compared lowercased; an entry ending in `*` is a prefix. */
export function isKeyListed(list: readonly string[], key: string): boolean {
    const normalized = normalizeConfigKey(key);
    return list.some((entry) =>
        entry.endsWith('*')
            ? normalized.startsWith(normalizeConfigKey(entry.slice(0, -1)))
            : normalized === normalizeConfigKey(entry)
    );
}

/** Whether a write the server made to `key` is published to clients. */
export function isPublishedServerKey(key: string): boolean {
    return isKeyListed(PUBLISH_ALLOW_LIST, key) && !isServerOnlyKey(key) && !isKeyListed(DERIVED_KEYS, key);
}

/**
 * @param value A raw header or query value
 * @returns The client id, or null if absent or malformed
 */
export function normalizeClientId(value: unknown): string | null {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null;
}

/** The read that matches each write, so a published value is what a client's own read would return. */
export const READ_FOR_WRITE: Readonly<Record<string, string>> = {
    setString: 'getString',
    setBool: 'getBool',
    setInt: 'getInt',
    setFloat: 'getFloat',
    setObject: 'getObject',
    setArray: 'getArray'
};

/** The body of a `config` message for the sync hub, before it is given its `seq`. */
export type ConfigMessageBody = {
    t: 'config';
    key: string;
    value?: unknown;
    removed: boolean;
    version: number;
    by: string | null;
};

/** A committed config write that changed the stored value. */
export type CommittedConfigWrite = {
    /** The setter the writer called, or `remove` */
    method: string;
    /** As the writer gave it */
    key: string;
    /** The string now stored; null once removed */
    stored: string | null;
    /** The key's version after the write */
    version: number;
    /** The client that made it; null for the server's own write or a client that gave no id */
    by: string | null;
    /** Whether a client made it over RPC */
    fromClient: boolean;
};

/**
 * The `config` message a committed write publishes, or null when it publishes
 * none. The value is read through the function that answers a client's read,
 * from the string the write stored, so it is what a client's own read would
 * return, with what clients may not see already left out.
 */
export async function configMessage(
    write: CommittedConfigWrite,
    configRepository: Record<string, any>
): Promise<ConfigMessageBody | null> {
    const { method, key } = write;
    if (isServerOnlyKey(key) || isKeyListed(DERIVED_KEYS, key)) {
        return null;
    }
    if (!write.fromClient && !isPublishedServerKey(key)) {
        return null;
    }
    const removed = write.stored === null;
    const message: ConfigMessageBody = { t: 'config', key, removed, version: write.version, by: write.by };
    if (removed || normalizeConfigKey(key) === SAVED_CREDENTIALS_KEY) {
        return message;
    }
    // The repository as it reads with this write's value stored.
    const stored = write.stored;
    const view = Object.create(configRepository, {
        getString: {
            value: async (_key: unknown, fallback: unknown = null) => (stored === 'undefined' ? fallback : stored)
        }
    });
    const value = await readConfigForClient(view, READ_FOR_WRITE[method] ?? 'getString', key, null);
    if (value === undefined || value === null) {
        return message;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== undefined && Buffer.byteLength(serialized) <= MAX_INLINE_VALUE_BYTES) {
        message.value = value;
    }
    return message;
}
