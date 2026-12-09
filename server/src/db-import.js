/**
 * One-time transfer of a desktop client's `VRCX.sqlite3` into the server
 * (the desktop's opt-in switch from local mode to headless mode, see
 * `client-desktop/` and the "Switch to headless server" settings entry).
 *
 * Two halves, because the database cannot be swapped under a running `serve`
 * (upstream's `database`/`configRepository` are module-level singletons, the
 * cookie jar and session secrets are cached at boot):
 *
 * 1. {@link receiveImport} (the `PUT /api/import` route, or the `import` CLI command via {@link stageImportFile}) streams
 *    the file to disk next to the server's database, validates it and renames it to `<db>.import-pending`. The server
 *    then exits with {@link IMPORT_EXIT_CODE} so its supervisor restarts it.
 * 2. {@link applyPendingImport} runs at the next `serve` start, after the write lock is taken and before anything opens
 *    the database. It backs up the current database, carries the server's own secrets (the keys in
 *    {@link SERVER_OWNED_CONFIG_KEYS}) over into the incoming one, and swaps the files. Startup then continues as
 *    normal: mounting the app migrates an older schema, and the imported cookies and `lastUserLoggedIn` let the server
 *    resume the VRChat session without a new login.
 *
 * Why the secrets are carried over: they live in the `configs` table of the
 * database being replaced. Without them every signed-in client token and API
 * key stops working and the TOTP secret has to be enrolled again.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { backupDatabaseBeforeStartup } from './db-backup.js';
import { readTargetDatabaseVersion } from './db.js';
import { log } from './log.js';
import { SQLiteShim } from './shims/sqlite.js';

/** Exit code after a staged import: non-zero so `on-failure` supervisors restart too (EX_TEMPFAIL). */
export const IMPORT_EXIT_CODE = 75;

/** Config keys that belong to the server, not to the data being imported. */
export const SERVER_OWNED_CONFIG_KEYS = ['VRCX_ServerTotpSecret', 'VRCX_ServerSessionSecret', 'VRCX_ServerApiKeys'];

/** Default upload cap: a heavily used VRCX database is a few hundred MB. */
export const DEFAULT_IMPORT_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The `configs` row key for a config name: upstream's `transformKey`
 * (`src/services/config.js`) stores `VRCX_databaseVersion` as
 * `config:vrcx_databaseversion`. Rows read or written here bypass
 * `configRepository`, so they must spell it the same way.
 *
 * @param {string} name
 * @returns {string}
 */
export function configRowKey(name) {
    return `config:${name.toLowerCase()}`;
}

const VERSION_KEY = configRowKey('VRCX_databaseVersion');

/** An import failure with the HTTP status the route answers with. */
export class ImportError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     */
    constructor(status, message) {
        super(message);
        this.name = 'ImportError';
        this.status = status;
    }
}

/**
 * @param {string} databasePath
 * @returns {string}
 */
export function pendingImportPath(databasePath) {
    return `${databasePath}.import-pending`;
}

/**
 * @param {string} databasePath
 * @returns {string}
 */
function partialImportPath(databasePath) {
    return `${databasePath}.import-partial`;
}

/**
 * @param {string} databasePath
 * @returns {boolean}
 */
export function hasPendingImport(databasePath) {
    return existsSync(pendingImportPath(databasePath));
}

/**
 * `VRCX_IMPORT_MAX_BYTES`, else {@link DEFAULT_IMPORT_MAX_BYTES}.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function resolveImportMaxBytes(env = process.env) {
    const raw = env.VRCX_IMPORT_MAX_BYTES;
    if (raw === undefined || raw === '') {
        return DEFAULT_IMPORT_MAX_BYTES;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        log.warn(`Ignoring invalid VRCX_IMPORT_MAX_BYTES ${JSON.stringify(raw)}; using the default.`);
        return DEFAULT_IMPORT_MAX_BYTES;
    }
    return Math.floor(value);
}

let importInProgress = false;

/**
 * Whether the file is a VRCX database this server can take, and its schema
 * version. Opens it read-only.
 *
 * @param {string} file
 * @param {{ targetVersion?: number }} [options]
 * @returns {{ version: number }}
 * @throws {ImportError}
 */
export function validateImportFile(file, { targetVersion = readTargetDatabaseVersion() } = {}) {
    const sqlite = new SQLiteShim();
    try {
        try {
            sqlite.open(file, { readOnly: true });
            const check = sqlite.Execute('PRAGMA quick_check');
            if (check[0]?.[0] !== 'ok') {
                throw new ImportError(422, `The database failed its integrity check (${String(check[0]?.[0])}).`);
            }
        } catch (err) {
            if (err instanceof ImportError) {
                throw err;
            }
            throw new ImportError(422, 'The file is not a readable SQLite database.');
        }

        const tables = sqlite.Execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'configs'");
        if (tables.length === 0) {
            throw new ImportError(422, 'The file has no `configs` table, so it is not a VRCX database.');
        }
        const rows = sqlite.Execute('SELECT value FROM configs WHERE key = @key', { '@key': VERSION_KEY });
        const version = Number(rows[0]?.[0]);
        if (!Number.isInteger(version) || version <= 0) {
            throw new ImportError(422, 'The database has no VRCX schema version; it was never run by VRCX.');
        }
        if (version > targetVersion) {
            throw new ImportError(
                409,
                `The database is at schema version ${version}, newer than this server's ${targetVersion}. ` +
                    'Update the server first.'
            );
        }
        return { version };
    } finally {
        sqlite.close();
    }
}

/**
 * Streams an upload to `<db>.import-partial`, validates it and renames it to
 * `<db>.import-pending`.
 *
 * @param {import('node:stream').Readable & { headers?: Record<string, any> }} source The request
 * @param {string} databasePath The server's own database
 * @param {{ maxBytes?: number; expectedSha256?: string }} [options]
 * @returns {Promise<{ bytes: number; version: number; sha256: string }>}
 * @throws {ImportError}
 */
export async function receiveImport(source, databasePath, { maxBytes = resolveImportMaxBytes(), expectedSha256 } = {}) {
    if (importInProgress) {
        throw new ImportError(409, 'Another import is already in progress.');
    }
    const declared = Number(source.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new ImportError(413, `The upload is larger than the ${maxBytes} byte limit (VRCX_IMPORT_MAX_BYTES).`);
    }
    importInProgress = true;
    const partial = partialImportPath(databasePath);
    rmSync(partial, { force: true });
    try {
        const hash = createHash('sha256');
        let bytes = 0;
        const meter = new Transform({
            transform(chunk, _encoding, callback) {
                bytes += chunk.length;
                if (bytes > maxBytes) {
                    callback(
                        new ImportError(
                            413,
                            `The upload is larger than the ${maxBytes} byte limit (VRCX_IMPORT_MAX_BYTES).`
                        )
                    );
                    return;
                }
                hash.update(chunk);
                callback(null, chunk);
            }
        });
        await pipeline(source, meter, createWriteStream(partial));
        if (bytes === 0) {
            throw new ImportError(400, 'The upload was empty.');
        }
        const sha256 = hash.digest('hex');
        if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) {
            throw new ImportError(422, 'The upload did not match its SHA-256 checksum; it was truncated or corrupted.');
        }
        const { version } = validateImportFile(partial);
        renameSync(partial, pendingImportPath(databasePath));
        log.info(`Staged a database import (${bytes} bytes, schema version ${version}); it is applied on restart.`);
        return { bytes, version, sha256 };
    } catch (err) {
        rmSync(partial, { force: true });
        if (err instanceof ImportError) {
            throw err;
        }
        // A dropped connection mid-upload surfaces as a stream error.
        throw new ImportError(400, `The upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
        importInProgress = false;
    }
}

/**
 * Stages a file already on disk (the `import` CLI command). The file should
 * be a closed database or a `VACUUM INTO` snapshot: a `-wal` next to it is
 * not read.
 *
 * @param {string} file
 * @param {string} databasePath
 * @returns {{ bytes: number; version: number }}
 * @throws {ImportError}
 */
export function stageImportFile(file, databasePath) {
    if (!existsSync(file)) {
        throw new ImportError(400, `${file} does not exist.`);
    }
    const partial = partialImportPath(databasePath);
    try {
        copyFileSync(file, partial);
        const { version } = validateImportFile(partial);
        renameSync(partial, pendingImportPath(databasePath));
        return { bytes: statSync(file).size, version };
    } catch (err) {
        rmSync(partial, { force: true });
        throw err;
    }
}

/**
 * @param {string} file
 * @param {string[]} keys
 * @returns {Map<string, string>}
 */
function readConfigKeys(file, keys) {
    const found = new Map();
    const sqlite = new SQLiteShim();
    try {
        sqlite.open(file, { readOnly: true });
        const tables = sqlite.Execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'configs'");
        if (tables.length === 0) {
            return found;
        }
        for (const key of keys) {
            const rows = sqlite.Execute('SELECT value FROM configs WHERE key = @key', { '@key': configRowKey(key) });
            if (rows.length > 0 && typeof rows[0][0] === 'string') {
                found.set(key, rows[0][0]);
            }
        }
    } finally {
        sqlite.close();
    }
    return found;
}

/**
 * @param {string} file
 * @param {Map<string, string>} values
 */
function writeConfigKeys(file, values) {
    if (values.size === 0) {
        return;
    }
    const sqlite = new SQLiteShim();
    try {
        sqlite.open(file);
        for (const [key, value] of values) {
            sqlite.ExecuteNonQuery('INSERT OR REPLACE INTO configs (`key`, `value`) VALUES (@key, @value)', {
                '@key': configRowKey(key),
                '@value': value
            });
        }
        // Folds the WAL into the file so renaming the main file alone is enough.
        sqlite.Execute('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
        sqlite.close();
    }
}

/**
 * Swaps a staged import in. Call with the database write lock held and
 * nothing having opened the database yet.
 *
 * @param {string} databasePath
 * @param {{ keep?: number }} [options] Backups to keep, as for the startup backup; at least one is always taken
 * @returns {Promise<boolean>} Whether an import was applied
 */
export async function applyPendingImport(databasePath, { keep = 1 } = {}) {
    const pending = pendingImportPath(databasePath);
    if (!existsSync(pending)) {
        return false;
    }

    try {
        validateImportFile(pending);
    } catch (err) {
        // Never apply, and never retry on every start either.
        const rejected = `${pending}.rejected`;
        renameSync(pending, rejected);
        log.error(
            `Discarded the staged import: ${err instanceof Error ? err.message : String(err)} (kept as ${rejected})`
        );
        return false;
    }

    const hadDatabase = existsSync(databasePath);
    /** @type {Map<string, string>} */
    let owned = new Map();
    if (hadDatabase) {
        try {
            owned = readConfigKeys(databasePath, SERVER_OWNED_CONFIG_KEYS);
        } catch (err) {
            log.warn('Could not read the server secrets from the current database', {
                message: err instanceof Error ? err.message : String(err)
            });
        }
        // An import replaces everything, so the backup is not optional even
        // when startup backups are switched off.
        await backupDatabaseBeforeStartup(databasePath, { keep: Math.max(1, keep) });
    }

    writeConfigKeys(pending, owned);

    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });
    rmSync(`${pending}-wal`, { force: true });
    rmSync(`${pending}-shm`, { force: true });
    renameSync(pending, databasePath);
    log.info(
        `Applied the staged database import${hadDatabase ? ' (the previous database is in backups/)' : ''}; ` +
            `kept ${owned.size} server secret(s).`
    );
    return true;
}
