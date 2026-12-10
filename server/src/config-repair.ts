/**
 * Removes config values stored as "[object Object]", once per `serve` start.
 *
 * No setting means that text: it is what `String(value)` makes of an object
 * given to a setter that stores text. A web bundle older than its server read
 * each config reply's `{value, version}` as the value and wrote it back so,
 * which left the language reading "[object Object]" in Settings and a JSON
 * setting that stops the app when it is parsed at start. The server now
 * refuses such writes (`rpc-access.ts`); this clears what was stored before.
 * Each key is removed through the versioned repository, so connected clients
 * hear of it, and every getter then reads the key's default.
 */
import type { DatabaseHandle } from './db/database.ts';
import { log } from './log.ts';

const OBJECT_STRING = '[object Object]';

/**
 * Run before the stores load, so none reads a removed value.
 *
 * @returns The keys removed, lowercased as stored
 */
export async function removeObjectStrings(handle: Pick<DatabaseHandle, 'sql' | 'configRepository'>): Promise<string[]> {
    const rows = await handle.sql.Execute(
        "SELECT substr(key, 8) FROM configs WHERE substr(key, 1, 7) = 'config:' AND value = @value ORDER BY key",
        { '@value': OBJECT_STRING }
    );
    const keys = rows.map(([key]) => String(key));
    for (const key of keys) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one removal at a time, each in a transaction of its own
        await handle.configRepository.remove(key);
    }
    if (keys.length > 0) {
        log.warn(`Removed config values stored as "${OBJECT_STRING}"; they read as their defaults now`, { keys });
    }
    return keys;
}
