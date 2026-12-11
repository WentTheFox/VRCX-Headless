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
 *    {@link SERVER_OWNED_CONFIG_KEYS}) and its revoked sessions over into the incoming one, and swaps the files.
 *    Startup then continues as normal: mounting the app migrates an older schema, and the imported cookies and
 *    `lastUserLoggedIn` let the server resume the VRChat session without a new login.
 *
 * Why the secrets are carried over: they live in the `configs` table of the
 * database being replaced. Without them every signed-in client token and API
 * key stops working and the TOTP secret has to be enrolled again. The
 * revoked sessions (`revoked_session`) go with them, or the import would
 * make logged-out tokens valid again. Once the server's session secret is
 * carried over, its revocation list is the only one that describes tokens
 * that secret signed, so it replaces the imported database's list outright:
 * an imported row for the same token (say one already marked expired) must
 * not win and get the revocation pruned at startup.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { backupDatabaseBeforeStartup } from './backup.ts';
import { readTargetDatabaseVersion } from './database.ts';
import { CREATE_REVOKED_SESSION_TABLE, SESSION_SECRET_CONFIG_KEY } from '../http-auth.ts';
import { log } from '../log.ts';
import { SERVER_SECRET_CONFIG_KEYS } from '../rpc-access.ts';
import { SQLiteShim } from './connection.ts';

/** Exit code after a staged import: non-zero so `on-failure` supervisors restart too (EX_TEMPFAIL). */
export const IMPORT_EXIT_CODE = 75;

/** Config keys that belong to the server, not to the data being imported: its secrets. */
export const SERVER_OWNED_CONFIG_KEYS = SERVER_SECRET_CONFIG_KEYS;

/** Default upload cap: a heavily used VRCX database is a few hundred MB. */
export const DEFAULT_IMPORT_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The `configs` row key for a config name: upstream's `transformKey`
 * (`src/services/config.js`) stores `VRCX_databaseVersion` as
 * `config:vrcx_databaseversion`. Rows read or written here bypass
 * `configRepository`, so they must spell it the same way.
 */
export function configRowKey(name: string): string {
    return `config:${name.toLowerCase()}`;
}

const VERSION_KEY = configRowKey('VRCX_databaseVersion');

/** An import failure with the HTTP status the route answers with. */
export class ImportError extends Error {
    name: any;
    status: any;

    constructor(status: number, message: string) {
        super(message);
        this.name = 'ImportError';
        this.status = status;
    }
}

export function pendingImportPath(databasePath: string): string {
    return `${databasePath}.import-pending`;
}

function partialImportPath(databasePath: string): string {
    return `${databasePath}.import-partial`;
}

export function hasPendingImport(databasePath: string): boolean {
    return existsSync(pendingImportPath(databasePath));
}

/**
 * `VRCX_IMPORT_MAX_BYTES`, else {@link DEFAULT_IMPORT_MAX_BYTES}.
 */
export function resolveImportMaxBytes(env: Record<string, string | undefined> = process.env): number {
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
 * @throws {ImportError}
 */
export function validateImportFile(
    file: string,
    { targetVersion = readTargetDatabaseVersion() }: { targetVersion?: number } = {}
): { version: number } {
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
 * @param source The request
 * @param databasePath The server's own database
 * @throws {ImportError}
 */
export async function receiveImport(
    source: import('node:stream').Readable & { headers?: Record<string, any> },
    databasePath: string,
    { maxBytes = resolveImportMaxBytes(), expectedSha256 }: { maxBytes?: number; expectedSha256?: string } = {}
): Promise<{ bytes: number; version: number; sha256: string }> {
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
 * @throws {ImportError}
 */
export function stageImportFile(file: string, databasePath: string): { bytes: number; version: number } {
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

function readConfigKeys(file: string, keys: readonly string[]): Map<string, string> {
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

/** @returns The `[jti, exp]` rows of `revoked_session`, none if the table is missing */
function readRevokedSessions(file: string): [string, number][] {
    const sqlite = new SQLiteShim();
    try {
        sqlite.open(file, { readOnly: true });
        const tables = sqlite.Execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'revoked_session'");
        if (tables.length === 0) {
            return [];
        }
        return sqlite.Execute('SELECT jti, exp FROM revoked_session') as [string, number][];
    } finally {
        sqlite.close();
    }
}

/**
 * @param replaceRevoked Clear the imported `revoked_session` first, because the server's own list is the authority for
 *   the session secret being carried over. Otherwise the server's rows are merged in, each keeping the later expiry.
 * @param dropSessionSecret Remove any session secret the imported database holds, so the server issues a new one.
 */
function writeServerState(
    file: string,
    values: Map<string, string>,
    revoked: [string, number][],
    { replaceRevoked, dropSessionSecret = false }: { replaceRevoked: boolean; dropSessionSecret?: boolean }
) {
    if (values.size === 0 && revoked.length === 0 && !replaceRevoked && !dropSessionSecret) {
        return;
    }
    const sqlite = new SQLiteShim();
    try {
        sqlite.open(file);
        // One transaction: a commit per row makes a long revocation list slow
        // to carry over, and a failure part-way leaves none of it written.
        sqlite.ExecuteNonQuery('BEGIN');
        try {
            if (revoked.length > 0 || replaceRevoked) {
                sqlite.ExecuteNonQuery(CREATE_REVOKED_SESSION_TABLE);
                if (replaceRevoked) {
                    sqlite.ExecuteNonQuery('DELETE FROM revoked_session');
                }
                for (const [jti, exp] of revoked) {
                    sqlite.ExecuteNonQuery(
                        'INSERT INTO revoked_session (jti, exp) VALUES (@jti, @exp) ' +
                            'ON CONFLICT (jti) DO UPDATE SET exp = max(coalesce(exp, 0), coalesce(excluded.exp, 0))',
                        { '@jti': jti, '@exp': exp }
                    );
                }
            }
            if (dropSessionSecret) {
                // The server issues a new one at start, which no earlier token matches.
                sqlite.ExecuteNonQuery('DELETE FROM configs WHERE `key` = @key', {
                    '@key': configRowKey(SESSION_SECRET_CONFIG_KEY)
                });
            }
            for (const [key, value] of values) {
                sqlite.ExecuteNonQuery('INSERT OR REPLACE INTO configs (`key`, `value`) VALUES (@key, @value)', {
                    '@key': configRowKey(key),
                    '@value': value
                });
            }
            sqlite.ExecuteNonQuery('COMMIT');
        } catch (err) {
            try {
                sqlite.ExecuteNonQuery('ROLLBACK');
            } catch {
                // SQLite may already have rolled back; the error that caused it is the one to report.
            }
            throw err;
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
 * @param [options] Backups to keep, as for the startup backup; at least one is always taken
 * @returns Whether an import was applied
 */
export async function applyPendingImport(databasePath: string, { keep = 1 }: { keep?: number } = {}): Promise<boolean> {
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
    let owned: Map<string, string> = new Map();
    let revoked: [string, number][] = [];
    let rotateSessionSecret = false;
    let backedUp = false;
    if (hadDatabase) {
        try {
            owned = readConfigKeys(databasePath, SERVER_OWNED_CONFIG_KEYS);
        } catch (err) {
            log.warn('Could not read the server secrets from the current database', {
                message: err instanceof Error ? err.message : String(err)
            });
        }
        try {
            revoked = readRevokedSessions(databasePath);
        } catch (err) {
            // The secret without its revocations would make every signed-out, unexpired token valid again: rotate it
            // instead, so every device signs in again.
            rotateSessionSecret = true;
            owned.delete(SESSION_SECRET_CONFIG_KEY);
            log.warn('Could not read the revoked sessions from the current database; every device must sign in again', {
                message: err instanceof Error ? err.message : String(err)
            });
        }
        // An import replaces everything, so the backup is not optional even
        // when startup backups are switched off.
        backedUp = (await backupDatabaseBeforeStartup(databasePath, { keep: Math.max(1, keep) })) !== null;
    }

    writeServerState(pending, owned, revoked, {
        replaceRevoked: owned.has(SESSION_SECRET_CONFIG_KEY),
        dropSessionSecret: rotateSessionSecret
    });

    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });
    rmSync(`${pending}-wal`, { force: true });
    rmSync(`${pending}-shm`, { force: true });
    renameSync(pending, databasePath);
    log.info(
        `Applied the staged database import${backedUp ? ' (the previous database is in backups/)' : ''}; ` +
            `kept ${owned.size} server secret(s).`
    );
    return true;
}
