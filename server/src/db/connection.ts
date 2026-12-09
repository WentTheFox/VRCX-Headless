/**
 * Headless implementation of the `window.SQLite` contract.
 *
 * This is a behavioural port of Dotnet/SQLite.cs. `src/services/sqlite.js` is
 * the only consumer and is used unmodified, so the contract below must match
 * the C# one exactly:
 *
 * Execute(sql, args)        -> object[][]  (rows as POSITIONAL arrays)
 * ExecuteJson(sql, args)    -> string      (JSON of the above)
 * ExecuteNonQuery(sql, args)-> number      (rows affected)
 * ExecuteInsert(sql, args)  -> number      (last_insert_rowid, 0 if no row inserted)
 *
 * Three fidelity requirements, each load-bearing:
 *
 * 1. Rows are positional arrays, not objects. Every caller in `src/services/database/**` indexes `row[0]`, `row[1]`, ...
 *    and depends on `SELECT` column order. Object rows would also silently collapse duplicate column names in joins.
 * 2. Unknown named parameters are ignored, matching System.Data.SQLite, which accepts parameters the statement never
 *    references.
 * 3. Error messages are SQLite's native text. `handleSQLiteError` in `src/services/sqlite.js` string-matches on 'database
 *    disk image is malformed', 'database or disk is full', 'database is locked' and 'disk I/O error' to decide which
 *    dialog to raise.
 */
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers';

import { normaliseArgs, openConnection, runStatement, type SQLiteArgs } from './driver.ts';
import { FENCE_MESSAGE, isFenced, resetFence, setFence } from './fence.ts';
import { PacedSQLite } from './sqlite-pacer.ts';

export { coerceParameter, normaliseArgs } from './driver.ts';

/** Set by {@link fenceSQLite} */
let fence: Error | null = null;

/**
 * Stops every statement on every connection from here on, the paced queue's
 * and the writer worker's included: each throws `reason`. For a process that
 * has lost the write lock (`lock.ts`), which must not write alongside the new
 * holder, not even what it still has queued. An open transaction is never
 * committed.
 *
 * Also sets the shared fence flag (`fence.ts`), which the lock's heartbeat
 * thread may already have set; either one stops this module's connections.
 */
export function fenceSQLite(reason: Error) {
    fence = reason;
    setFence();
}

/** For tests. */
export function resetSQLiteFence() {
    fence = null;
    resetFence();
}

/** The fence's error, or null while not fenced. */
function currentFence(): Error | null {
    if (fence !== null) {
        return fence;
    }
    return isFenced() ? new Error(FENCE_MESSAGE) : null;
}

export class SQLiteShim {
    #db: DatabaseSync | null = null;
    #location: string = '';

    /**
     * @param location Absolute path to the VRCX.sqlite3 file
     */
    open(location: string, options: { readOnly?: boolean } = {}) {
        const fenced = currentFence();
        if (fenced !== null) {
            throw fenced;
        }
        if (this.#db) {
            throw new Error(`SQLite is already open at ${this.#location}`);
        }
        this.#location = location;
        this.#db = openConnection(location, { readOnly: options.readOnly === true });
        return this;
    }

    close() {
        this.#db?.close();
        this.#db = null;
    }

    get isOpen() {
        return this.#db !== null;
    }

    get location() {
        return this.#location;
    }

    /** Whether a transaction is open (false when closed). */
    get inTransaction() {
        return this.#db?.isTransaction ?? false;
    }

    #require(): DatabaseSync {
        const fenced = currentFence();
        if (fenced !== null) {
            throw fenced;
        }
        if (!this.#db) {
            throw new Error('SQLite connection is not open; call open() first');
        }
        return this.#db;
    }

    #run(method: 'Execute' | 'ExecuteJson' | 'ExecuteNonQuery' | 'ExecuteInsert', sql: string, args: SQLiteArgs) {
        const db = this.#require();
        const params = normaliseArgs(args);
        return runStatement(db.prepare(sql), method, params);
    }

    /**
     * @returns Rows as positional arrays
     */
    Execute(sql: string, args: Record<string, unknown> | Map<string, unknown> | null = null): any[][] {
        return this.#run('Execute', sql, args) as any[][];
    }

    /**
     * @returns JSON-encoded rows
     */
    ExecuteJson(sql: string, args: Record<string, unknown> | Map<string, unknown> | null = null): string {
        return this.#run('ExecuteJson', sql, args) as string;
    }

    /**
     * @returns Rows affected
     */
    ExecuteNonQuery(sql: string, args: Record<string, unknown> | Map<string, unknown> | null = null): number {
        return this.#run('ExecuteNonQuery', sql, args) as number;
    }

    /**
     * Mirror of `Dotnet/SQLite.cs`'s `ExecuteInsert`: the new row id when a row
     * was actually inserted, 0 when `INSERT OR IGNORE` skipped it.
     */
    ExecuteInsert(sql: string, args: Record<string, unknown> | Map<string, unknown> | null = null): number {
        return this.#run('ExecuteInsert', sql, args) as number;
    }
}

export const sqliteShim = new SQLiteShim();

/** The pacer `window.SQLite` points at */
let pacedSQLite: PacedSQLite | null = null;

/**
 * Publish the shim as `window.SQLite`, which is where `src/services/sqlite.js`
 * looks for it. Must be called before importing any module that touches the DB.
 *
 * Published behind a {@link PacedSQLite}, so upstream loops of database calls
 * are time-sliced instead of holding the event loop; see `sqlite-pacer.ts`.
 * The shim itself is returned for server code that needs synchronous calls.
 */
export function installSQLiteGlobal(instance: SQLiteShim = sqliteShim) {
    pacedSQLite = new PacedSQLite(instance);
    globalThis.SQLite = pacedSQLite;
    return instance;
}

/**
 * Writes everything still queued behind the time-slicer before the connection
 * closes, and lets the callers waiting on those statements run: the time-slicer
 * only resumes on a timer, and shutdown has none left. Anything those callers
 * queue is written on the next pass.
 *
 * Called on the way out of `serve`, `pipeline` and `login` in `cli.ts`; a
 * queued write would otherwise be lost with the process. Bounded, so a
 * background writer like the update loop cannot hold shutdown open.
 */
export async function flushPacedSQLite(): Promise<void> {
    if (pacedSQLite === null) {
        return;
    }
    for (let pass = 0; pass < 100; pass += 1) {
        pacedSQLite.flush();
        // The yield runs the promise continuations of the flushed statements,
        // which is where any follow-up write is issued.
        // oxlint-disable-next-line eslint/no-await-in-loop -- each pass must see the writes the last one issued
        await new Promise((resolve) => setImmediate(resolve));
        if (pacedSQLite.pending === 0) {
            return;
        }
    }
}
