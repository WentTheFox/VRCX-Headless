/**
 * `config.snapshot`: every config key a client may read, with its version, in
 * one reply, so a client starts from one call instead of one per key.
 *
 * Each value goes through the same read function as a getter over RPC and a
 * `config` message (`rpc-access.ts`), so the snapshot cannot show what those
 * keep back: server-only keys are left out, saved logins are redacted and the
 * primary-password flag reads as off. A value over the inline limit keeps its
 * entry and version without the value, and a client reads it over RPC. A key
 * removed since it was written is a tombstone with its version, so a client
 * can tell it from a key it never had, and an older `config` message cannot
 * bring it back.
 */
import {
    MAX_INLINE_VALUE_BYTES,
    MAX_SNAPSHOT_KEY_LENGTH,
    type ConfigSnapshotType
} from '../../../shared/protocol/messages.ts';
import type { DatabaseHandle } from '../db/database.ts';
import { log } from '../log.ts';
import { isServerOnlyKey, readConfigForClient } from '../rpc-access.ts';

/**
 * Keys are stored under a `config:` prefix (`src/services/config.js`), which
 * is stripped. One statement, so the values and their versions are read at one point:
 * every stored key with its version (0 when never versioned), then every
 * versioned key no longer stored, with a null value.
 */
const SNAPSHOT_QUERY =
    "SELECT substr(c.key, 8), c.value, COALESCE(v.version, 0) FROM configs c LEFT JOIN config_version v ON v.key = substr(c.key, 8) WHERE substr(c.key, 1, 7) = 'config:' " +
    "UNION ALL SELECT v.key, NULL, v.version FROM config_version v WHERE NOT EXISTS (SELECT 1 FROM configs c WHERE c.key = 'config:' || v.key)";

/** For a handle opened without versions (read-only), which has no `config_version` table. */
const UNVERSIONED_QUERY = "SELECT substr(key, 8), value, 0 FROM configs WHERE substr(key, 1, 7) = 'config:'";

type SnapshotEntry = ConfigSnapshotType['keys'][string];

/** A stored string as a client reads it with `getString`, or null when the client may not read the key. */
async function clientString(
    configRepository: Record<string, any>,
    key: string,
    stored: string
): Promise<string | null> {
    if (isServerOnlyKey(key)) {
        return null;
    }
    // The repository as it reads with this value stored, so the read rules apply to the value just read.
    const view = Object.create(configRepository, {
        getString: { value: async () => stored }
    });
    const value = await readConfigForClient(view, 'getString', key, null);
    if (value === null || value === undefined) {
        return null;
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
}

export async function buildConfigSnapshot(handle: DatabaseHandle): Promise<ConfigSnapshotType> {
    const rows = await handle.sql.Execute(handle.configVersions === undefined ? UNVERSIONED_QUERY : SNAPSHOT_QUERY);
    const keys: Record<string, SnapshotEntry> = Object.create(null);
    for (const [rawKey, rawValue, rawVersion] of rows) {
        const key = String(rawKey).toLowerCase();
        if (isServerOnlyKey(key)) {
            continue;
        }
        if (key.length > MAX_SNAPSHOT_KEY_LENGTH) {
            // A client refuses a snapshot with a longer key whole; this one is still read over RPC.
            log.warn('Left a config key longer than the snapshot allows out of the settings snapshot', {
                key: `${key.slice(0, 64)}...`,
                length: key.length
            });
            continue;
        }
        const version = Number(rawVersion);
        if (rawValue === null || rawValue === undefined) {
            // Removed, or stored as SQL null, which every getter reads as missing.
            keys[key] = { removed: true, version };
            continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- the read function only awaits the view above, never the database
        const value = await clientString(handle.configRepository, key, String(rawValue));
        if (value === null) {
            continue;
        }
        keys[key] = Buffer.byteLength(value) > MAX_INLINE_VALUE_BYTES ? { version } : { value, version };
    }
    return { keys };
}
