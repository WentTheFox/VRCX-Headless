/**
 * Opens VRCX.sqlite3 and runs the *existing* JavaScript migration layer against
 * it — `src/services/database/**` and `src/services/config.js` are imported
 * unmodified. This module is the proof of the whole design: if the data layer
 * runs here, the server can own the database without forking it.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { loadDiscordIds } from '../discord-ids.ts';
import { installEntityCacheBackfill } from '../entity-cache-backfill.ts';
import { installFeedDedup } from '../feed-dedup.ts';
import { installSeenAvatars } from '../seen-avatars.ts';
import { repoRoot } from '../globals.ts';
import { log } from '../log.ts';
import { resolveDatabasePath } from '../paths.ts';
import { installSQLiteGlobal, SQLiteShim } from './connection.ts';
import { Gateway } from './gateway.ts';
import { scopeDatabaseCalls } from './scopes.ts';
import { startWriterWorker } from './writer-client.ts';

/**
 * Target schema version, as hardcoded in `updateDatabaseVersion()` in
 * src/stores/vrcx.js. Read out of the source rather than duplicated, so an
 * upstream bump is picked up instead of silently skipping migrations.
 */
export function readTargetDatabaseVersion(): number {
    const fallback = 16;
    try {
        const source = readFileSync(path.join(repoRoot, 'vrcx', 'src', 'stores', 'vrcx.js'), 'utf8');
        const match = source.match(/const\s+databaseVersion\s*=\s*(\d+)\s*;/);
        if (match) {
            return Number(match[1]);
        }
        log.warn(
            'Could not find `const databaseVersion = N` in src/stores/vrcx.js; ' +
                `falling back to ${fallback}. Check the upstream-merge checklist in CLAUDE.md.`
        );
    } catch (err) {
        log.warn('Could not read src/stores/vrcx.js for the schema version', err);
    }
    return fallback;
}

/** The `window.SQLite` contract; every method may return its value or a promise of it. */
export type SQLiteContract = {
    Execute(sql: string, args?: Record<string, unknown> | Map<string, unknown> | null): any[][] | Promise<any[][]>;
    ExecuteJson(sql: string, args?: Record<string, unknown> | Map<string, unknown> | null): string | Promise<string>;
    ExecuteNonQuery(
        sql: string,
        args?: Record<string, unknown> | Map<string, unknown> | null
    ): number | Promise<number>;
    ExecuteInsert(sql: string, args?: Record<string, unknown> | Map<string, unknown> | null): number | Promise<number>;
};

export type DatabaseHandle = {
    databasePath: string;
    /** The in-process connection, for synchronous calls; null when the writer worker owns the connection */
    sqlite: SQLiteShim | null;
    /** What `window.SQLite` points at, in either mode: `await handle.sql.Execute(...)` */
    sql: SQLiteContract;
    database: Record<string, Function>;
    dbVars: { userId: string; userPrefix: string; maxTableSize: number; searchTableSize: number };
    configRepository: any;
    /** With a direct connection, closes it at once; with the worker, once what is queued has run */
    close: () => Promise<void>;
};

/**
 * @param [options] `connection`: `'direct'` (the default) opens the file on
 *   this thread, behind the time-slicer; `'worker'` starts the writer worker
 *   and installs a gateway to it as `window.SQLite`. `onWriterExit` is called
 *   if that worker dies while the database is open: the process must then
 *   exit, since a writer started again could resume inside a transaction.
 */
export async function openDatabase(
    options: {
        readOnly?: boolean;
        create?: boolean;
        databasePath?: string;
        connection?: 'direct' | 'worker';
        onWriterExit?: (err: Error) => void;
    } = {}
): Promise<DatabaseHandle> {
    const resolved = resolveDatabasePath();
    const databasePath = options.databasePath ? path.resolve(options.databasePath) : resolved.databasePath;

    if (!existsSync(databasePath)) {
        if (options.create === false) {
            throw new Error(
                `No VRCX database at ${databasePath} (${resolved.source}). ` +
                    'Set VRCX_DATABASE or VRCX_DATA_DIR to point at an existing install.'
            );
        }
        mkdirSync(path.dirname(databasePath), { recursive: true });
        log.info(`Creating a new database at ${databasePath}`);
    }

    let sqlite: SQLiteShim | null = null;
    let close: () => Promise<void>;
    if (options.connection === 'worker') {
        const writer = await startWriterWorker(databasePath, { readOnly: options.readOnly === true });
        if (options.onWriterExit) {
            writer.onExit(options.onWriterExit);
        }
        const gateway = new Gateway(writer);
        globalThis.SQLite = gateway;
        close = () => gateway.close();
    } else {
        const shim = new SQLiteShim().open(databasePath, {
            readOnly: options.readOnly === true
        });
        sqlite = shim;
        installSQLiteGlobal(shim);
        close = () => {
            // At once, so a caller that does not await it is closed all the same.
            shim.close();
            return Promise.resolve();
        };
    }
    const sql: SQLiteContract = globalThis.SQLite;

    // Imported *after* `window.SQLite` exists. These are the real upstream
    // modules; the alias map in server/aliases.ts swaps out their browser-only
    // dependencies at resolution time.
    const { database, dbVars } = await import('../../../vrcx/src/services/database/index.js');
    const { default: configRepository } = await import('../../../vrcx/src/services/config.js');
    installFeedDedup(database, dbVars);
    // After the dedup wrapper, so a collapsed duplicate event still upserts once.
    installSeenAvatars(database, dbVars);
    installEntityCacheBackfill(database, dbVars);
    // Outermost: a transaction belongs to the facade call that began it
    // (`sqlite-pacer.ts`), so the wrappers above run inside that call too.
    scopeDatabaseCalls(database);
    if (options.readOnly !== true) {
        await loadDiscordIds();
    }

    return {
        databasePath,
        sqlite,
        sql,
        database,
        dbVars,
        configRepository,
        close
    };
}

/**
 * Runs the same sequence the desktop app runs at boot
 * (src/stores/vrcx.js:updateDatabaseVersion), minus the UI.
 *
 * @param [options] When given, also creates that account's
 *   per-user prefixed tables, as the desktop app does after login.
 */
export async function migrate(
    handle: DatabaseHandle,
    options: { userId?: string } = {}
): Promise<{ fromVersion: number; toVersion: number; migrated: boolean }> {
    const { database, configRepository } = handle;
    const toVersion = readTargetDatabaseVersion();

    await configRepository.init();
    const fromVersion = await configRepository.getInt('VRCX_databaseVersion', 0);

    if (options.userId) {
        // `upgradeDatabaseVersion` discovers per-user tables via `sqlite_schema`
        // LIKE queries, so existing accounts migrate without this. It is needed
        // only to create tables for an account the DB has never seen.
        await database.initUserTables(options.userId);
    }

    if (fromVersion >= toVersion) {
        log.info(`Database already at version ${fromVersion}; nothing to do.`);
        return { fromVersion, toVersion, migrated: false };
    }

    log.info(`Updating database from ${fromVersion} to ${toVersion}...`);
    await database.upgradeDatabaseVersion();
    await database.vacuum();
    await database.optimize();
    await configRepository.setInt('VRCX_databaseVersion', toVersion);
    log.info('Database update complete.');

    return { fromVersion, toVersion, migrated: true };
}
