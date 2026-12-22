/**
 * Opens VRCX.sqlite3 and runs the *existing* JavaScript migration layer against
 * it — `src/services/database/**` and `src/services/config.js` are imported
 * unmodified. This module is the proof of the whole design: if the data layer
 * runs here, the server can own the database without forking it.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { installCommitGate, type GatePublish } from '../commit/gate.ts';
import type { ChangedSet } from '../commit/changed.ts';
import { applyCommittedSetting } from '../commit/settings-apply.ts';
import type { ConfigMessageBody } from '../config-sync.ts';
import { apiRowRecorder } from '../device/api-rows.ts';
import { ensureDeviceTables } from '../device/tables.ts';
import { loadDiscordIds } from '../discord-ids.ts';
import { installEntityCacheBackfill } from '../entity-cache-backfill.ts';
import { installServerPlayerListGuard } from '../device/server-player-list.ts';
import { installFeedDedup } from '../feed-dedup.ts';
import { installSeenAvatars } from '../seen-avatars.ts';
import { repoRoot } from '../globals.ts';
import { releaseLock } from '../lock.ts';
import { log } from '../log.ts';
import { resolveDatabasePath } from '../paths.ts';
import { installSQLiteGlobal, SQLiteShim } from './connection.ts';
import { createConfigVersionTable, installConfigVersions, type ConfigVersionReader } from './config-versions.ts';
import { setFence } from './fence.ts';
import { Gateway, ShutdownError } from './gateway.ts';
import { startCheckpoints } from './maintenance.ts';
import { currentLane, Scope, scopeDatabaseCalls } from './scopes.ts';
import { startWriterWorker } from './writer-client.ts';

/**
 * Target schema version, as hardcoded in `updateDatabaseVersion()` in
 * src/stores/vrcx.js. Read out of the source rather than duplicated, so an
 * upstream bump is picked up instead of silently skipping migrations.
 */
export function readTargetDatabaseVersion(): number {
    const fallback = 16;
    try {
        const source = readFileSync(path.join(repoRoot, 'vrcx-patched', 'src', 'stores', 'vrcx.js'), 'utf8');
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
    /** Each config key's version and stored string; absent for a read-only open */
    configVersions?: ConfigVersionReader;
    /** Tells clients to re-read a set, once the current call's writes commit; absent for a read-only open */
    publishChanged?: (set: ChangedSet) => void;
    /**
     * With a direct connection, closes it at once. With the worker: stops
     * accepting statements, waits for those queued (at most `deadlineMs`),
     * then closes the worker, terminating it if it does not confirm in time.
     */
    close: (options?: { deadlineMs?: number; closeDeadlineMs?: number }) => Promise<void>;
};

/**
 * @param [options] `connection`: `'direct'` (the default) opens the file on
 *   this thread, its statements run synchronously; `'worker'` starts the writer worker
 *   and installs a gateway to it as `window.SQLite`. `onWriterExit` is called
 *   if that worker dies while the database is open: the process must then
 *   exit, since a writer started again could resume inside a transaction.
 *   `checkpoints` (worker only) checkpoints the write-ahead log on a timer, for
 *   a process that keeps the database open (`maintenance.ts`). A writable
 *   open installs the commit gate (`commit/gate.ts`), which hands `publish` each stored
 *   row and changed set the sync channel announces, and each committed config
 *   write that changes a value (`config-versions.ts`).
 */
export async function openDatabase(
    options: {
        readOnly?: boolean;
        create?: boolean;
        databasePath?: string;
        connection?: 'direct' | 'worker';
        onWriterExit?: (err: Error) => void;
        checkpoints?: boolean;
        publish?: GatePublish & ((message: ConfigMessageBody) => unknown);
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
    let gateway: Gateway | null = null;
    let close: DatabaseHandle['close'];
    if (options.connection === 'worker') {
        const writer = await startWriterWorker(databasePath, { readOnly: options.readOnly === true });
        if (options.onWriterExit) {
            writer.onExit(options.onWriterExit);
        }
        gateway = new Gateway(writer);
        globalThis.SQLite = gateway;
        // The first ones run minutes from now, long after the migrations.
        const checkpoints = options.checkpoints === true ? startCheckpoints(gateway) : null;
        const opened = gateway;
        close = (closeOptions) => {
            checkpoints?.stop();
            return opened.close(closeOptions);
        };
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
    const { database, dbVars } = await import('../../../vrcx-patched/src/services/database/index.js');
    const { default: configRepository } = await import('../../../vrcx-patched/src/services/config.js');
    let publishChanged: ((set: ChangedSet) => void) | undefined;
    if (options.readOnly !== true) {
        // Beneath `feed-dedup`, so a duplicate it collapses publishes nothing.
        // Installed without a sync channel too (`pipeline`), so the world joins
        // a command writes from the API are recorded all the same.
        const gate = installCommitGate(database, options.publish ?? (() => {}), {
            // A direct connection has stored each statement by the time it returns.
            afterCommit: gateway === null ? (fn) => fn() : (fn) => gateway.afterCommit(fn),
            // A transaction of its own unless the call already runs in one.
            atomic:
                gateway === null
                    ? undefined
                    : (fn) =>
                          gateway.inCallTransaction ? fn() : gateway.runInTransaction(new Scope(currentLane()), fn),
            afterWrite: apiRowRecorder(sql, () => dbVars.userId || null)
        });
        publishChanged = (set) => gate.publishChanged(set);
        const closeDatabase = close;
        close = (closeOptions) => {
            gate.stop();
            return closeDatabase(closeOptions);
        };
    }
    let configVersions: ConfigVersionReader | undefined;
    if (options.readOnly !== true) {
        await createConfigVersionTable(sql);
        await ensureDeviceTables(sql);
        configVersions = installConfigVersions(configRepository, {
            sql,
            publish: options.publish,
            apply: applyCommittedSetting
        });
    }
    installFeedDedup(database, dbVars);
    // The server rebuilds a session's instance itself; upstream's loader would read a narrower window.
    installServerPlayerListGuard(database);
    // After the dedup wrapper, so a collapsed duplicate event still upserts once.
    installSeenAvatars(database, dbVars);
    installEntityCacheBackfill(database, dbVars);
    // Outermost: a transaction belongs to the facade call that began it
    // (`scopes.ts`), so the wrappers above run inside that call too.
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
        configVersions,
        publishChanged,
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

/**
 * Closes a long-running command's database on the way out: what is queued is
 * written, for at most a few seconds, then the worker closes. The caller
 * releases the write lock only after this resolves, so no other process can
 * open the file while this one may still write to it.
 *
 * @param [options] `lostLock`: another process holds the lock now, so nothing
 *   queued may run
 */
export async function shutdownDatabase(
    handle: DatabaseHandle,
    { lostLock = false }: { lostLock?: boolean } = {}
): Promise<void> {
    if (lostLock) {
        // Normally set already, by whoever noticed the loss.
        setFence();
    }
    await handle.close();
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * For a one-shot command on the worker, before it closes: waits until no
 * statement has been held or in flight for `quietMs`, at most `deadlineMs`.
 * Closing stops accepting at once, so without this a write that upstream
 * issues only after an un-awaited read (the saved credentials after a login,
 * say) would be refused. Background work that never goes quiet is cut off
 * at the deadline, as before.
 *
 * @returns Whether the database went quiet in time
 */
export async function settleWrites(
    handle: DatabaseHandle,
    { quietMs = 100, deadlineMs = 5000 }: { quietMs?: number; deadlineMs?: number } = {}
): Promise<boolean> {
    const sql = handle.sql;
    if (!(sql instanceof Gateway)) {
        return true;
    }
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each pass waits for what the last one let run
        await Promise.race([sql.idle(), wait(deadline - Date.now())]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- the quiet window starts only once idle
        await wait(Math.min(quietMs, deadline - Date.now()));
        const { queueDepth, inFlight } = sql.stats();
        if (queueDepth === 0 && inFlight === 0) {
            return true;
        }
    }
    return false;
}

/**
 * For a long-running command whose start-up failed after the database opened:
 * writes what is queued (a cookie jar cleared after a refused session, say)
 * and closes the worker, and only then releases the write lock, so no other
 * process opens the file while this one may still write to it. A failure to
 * close is logged; the caller rethrows the start-up error.
 *
 * @param [release] For tests
 */
export async function closeAfterFailedStart(
    handle: DatabaseHandle,
    databasePath: string,
    release: (databasePath: string) => void = releaseLock
): Promise<void> {
    try {
        await shutdownDatabase(handle);
    } catch (err) {
        log.error('Could not close the database after a failed start', {
            message: err instanceof Error ? err.message : String(err)
        });
    }
    release(databasePath);
}

/**
 * Drops `console.error` calls whose only argument is a {@link ShutdownError}.
 * Upstream's update loop cannot be stopped; once the database stops accepting
 * statements, each of its ticks would log that refusal until the process
 * exits. Any other error still shows.
 *
 * @returns Puts the original `console.error` back
 */
export function quietShutdownErrors(): () => void {
    const original = console.error;
    console.error = (...args: unknown[]) => {
        if (args.length === 1 && args[0] instanceof ShutdownError) {
            return;
        }
        original(...args);
    };
    return () => {
        console.error = original;
    };
}
