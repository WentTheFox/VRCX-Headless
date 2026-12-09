/**
 * `config_version`: a version per config key, raised in the same transaction
 * as each write that changes the key's stored value, a removal included.
 * Fork-owned, created here as the `cookies` table is. A key with no row has
 * version 0; a removed key keeps its row.
 *
 * {@link installConfigVersions} wraps the server's `configRepository` setters
 * and `remove`, for every caller, the server's own stores included:
 *
 * - A write whose value equals the stored value stores nothing, raises nothing and publishes nothing. Upstream rewrites
 *   unchanged values often (every client start rewrites `VRCX_tablePageSize` and removes `VRCX_navWidth`), and a raised
 *   but unpublished version would make every other client's next write of that key look stale.
 * - Any other write stores the value and raises the version in one transaction, so the two never disagree after a crash.
 *   A client's write over RPC already runs in a transaction of its own with its request record (`rpc.ts`), which the
 *   write joins.
 * - The `config` message (`config-sync.ts`) leaves only once that transaction has committed, and never for one that
 *   rolled back.
 */
import { changedBy } from '../commit/gate.ts';
import { configMessage, type CommittedConfigWrite, type ConfigMessageBody } from '../config-sync.ts';
import { log } from '../log.ts';
import { SETTINGS_KEYS_BY_KEY } from '../../../shared/protocol/settings-keys.ts';
import { normalizeConfigKey, readConfigForClient } from '../rpc-access.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import type { SQLiteContract } from './database.ts';
import { Gateway } from './gateway.ts';
import { currentLane, Scope } from './scopes.ts';

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `config_version` (`key` TEXT PRIMARY KEY, `version` INTEGER NOT NULL)';

export async function createConfigVersionTable(sql: SQLiteContract): Promise<void> {
    await sql.ExecuteNonQuery(CREATE_TABLE);
}

/** The string each setter stores, as `src/services/config.js` converts it. */
const STORED_FORM: Readonly<Record<string, (value: unknown) => string>> = {
    setString: (value) => String(value),
    setBool: (value) => (value ? 'true' : 'false'),
    setInt: (value) => String(value),
    setFloat: (value) => String(value),
    setObject: (value) => String(JSON.stringify(value)),
    setArray: (value) => String(JSON.stringify(value))
};

export const CONFIG_SETTER_METHODS: readonly string[] = Object.keys(STORED_FORM);

/** Whether `method` is a `configRepository` write: a setter or `remove`. */
export function isConfigWrite(method: unknown): boolean {
    return method === 'remove' || (typeof method === 'string' && Object.hasOwn(STORED_FORM, method));
}

/**
 * The string a write leaves stored, or null for a `remove`.
 *
 * @param method A setter, or `remove`
 */
export function storedFormOf(method: string, value: unknown): string | null {
    return method === 'remove' ? null : STORED_FORM[method](value);
}

/** Reads a key's version and stored string. */
export type ConfigVersionReader = {
    /** 0 for a key never written. */
    getVersion(key: unknown): Promise<number>;
    /** The raw stored string, or null when the key is not stored. */
    readStored(key: unknown): Promise<string | null>;
};

export function configVersionReader(sql: SQLiteContract): ConfigVersionReader {
    return {
        async getVersion(key) {
            const rows = await sql.Execute('SELECT version FROM config_version WHERE key = @key', {
                '@key': normalizeConfigKey(key)
            });
            return rows.length === 0 ? 0 : Number(rows[0][0]);
        },
        async readStored(key) {
            const rows = await sql.Execute('SELECT value FROM configs WHERE key = @key', {
                '@key': `config:${normalizeConfigKey(key)}`
            });
            const value = rows[0]?.[0];
            return value === undefined || value === null ? null : String(value);
        }
    };
}

/** Raises a key's version and returns the new one. */
async function raiseVersion(sql: SQLiteContract, key: string): Promise<number> {
    const rows = await sql.Execute(
        'INSERT INTO config_version (key, version) VALUES (@key, 1) ' +
            'ON CONFLICT(key) DO UPDATE SET version = version + 1 RETURNING version',
        { '@key': normalizeConfigKey(key) }
    );
    return Number(rows[0][0]);
}

export type ConfigVersionOptions = {
    sql: SQLiteContract;
    /** Hands each `config` message to the sync hub. */
    publish?: (message: ConfigMessageBody) => unknown;
    /** Applies a client's committed write to the server's own stores. */
    apply?: (write: CommittedConfigWrite) => unknown;
};

/**
 * Wraps `configRepository`'s setters and `remove` in place.
 *
 * @returns The reader the wrapper uses
 */
export function installConfigVersions(
    configRepository: Record<string, any>,
    { sql, publish, apply }: ConfigVersionOptions
): ConfigVersionReader {
    const reader = configVersionReader(sql);
    const gateway = sql instanceof Gateway ? sql : null;
    // A direct connection has stored each statement by the time it returns.
    const afterCommit = gateway === null ? (fn: () => void) => fn() : (fn: () => void) => gateway.afterCommit(fn);
    // The class's own methods, not whatever an earlier open installed: every process shares the one repository.
    const prototype = Object.getPrototypeOf(configRepository);
    const setString: (key: unknown, value: string) => Promise<void> = prototype.setString;
    const remove: (key: unknown) => Promise<void> = prototype.remove;

    const changeAndRaise = async (method: string, key: string, stored: string | null) => {
        if ((await reader.readStored(key)) === stored) {
            return;
        }
        if (stored === null) {
            await remove.call(configRepository, key);
        } else {
            await setString.call(configRepository, key, stored);
        }
        const caller = currentCaller();
        const write: CommittedConfigWrite = {
            method,
            key,
            stored,
            version: await raiseVersion(sql, key),
            by: changedBy(caller),
            fromClient: caller !== SERVER_CALLER
        };
        const message = publish === undefined ? null : await configMessage(write, configRepository);
        afterCommit(() => {
            if (write.fromClient && apply !== undefined) {
                void Promise.resolve()
                    .then(() => apply(write))
                    .catch((err) =>
                        log.warn('A setting was stored but not applied on the server', {
                            key,
                            message: err instanceof Error ? err.message : String(err)
                        })
                    );
            }
            if (message !== null) {
                publish(message);
            }
        });
    };

    const write = async (method: string, key: unknown, stored: string | null): Promise<void> => {
        const typedKey = String(key);
        if (gateway === null || gateway.inCallTransaction) {
            await changeAndRaise(method, typedKey, stored);
            return;
        }
        // Most writes from the server's own stores change nothing: no transaction for those.
        if ((await reader.readStored(typedKey)) === stored) {
            return;
        }
        await gateway.runInTransaction(new Scope(currentLane()), () => changeAndRaise(method, typedKey, stored));
    };

    for (const method of CONFIG_SETTER_METHODS) {
        configRepository[method] = (key: unknown, value: unknown) => write(method, key, storedFormOf(method, value));
    }
    configRepository.remove = (key: unknown) => write('remove', key, null);
    return reader;
}

/** A whole-value write refused because it was based on an older version than the stored one. */
export class StaleBaseError extends Error {
    readonly code = 'staleBase';
    readonly current: { value: unknown; version: number };

    constructor(key: string, current: { value: unknown; version: number }) {
        super(`staleBase: ${key} changed since this client read it (now version ${current.version})`);
        this.name = 'StaleBaseError';
        this.current = current;
    }
}

/**
 * A client's write of a whole-value key must name the version its value was
 * based on: one with no `base`, or an older one than the stored version, is
 * refused, unless it stores the value already stored, which changes nothing.
 * Run inside the write's transaction, so the version cannot move between the
 * check and the write.
 *
 * @throws {StaleBaseError} With the stored value, read as a client reads it, and its version
 */
export async function checkBase(
    reader: ConfigVersionReader,
    configRepository: Record<string, any>,
    method: string,
    args: unknown[],
    base: unknown
): Promise<void> {
    const key = String(args[0]);
    const row = SETTINGS_KEYS_BY_KEY.get(normalizeConfigKey(key));
    if (row?.wholeValue !== true) {
        return;
    }
    if ((await reader.readStored(key)) === storedFormOf(method, args[1])) {
        return;
    }
    const version = await reader.getVersion(key);
    if (typeof base === 'number' && Number.isInteger(base) && base >= version) {
        return;
    }
    const value = await readConfigForClient(configRepository, row.parse.getter, key, null);
    throw new StaleBaseError(key, { value, version });
}
