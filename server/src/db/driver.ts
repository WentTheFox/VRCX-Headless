/**
 * The `node:sqlite` calls behind the `window.SQLite` contract, shared by the
 * in-process shim (`connection.ts`) and the writer worker (`writer-worker.ts`),
 * so the two cannot drift: parameter coercion, the pragmas a connection opens
 * with, and how each method runs a statement and shapes its result.
 *
 * Imports nothing but `node:sqlite`: the writer worker runs without the
 * server's loader hooks.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type SQLiteArgs = Record<string, unknown> | Map<string, unknown> | null | undefined;

export type BindValue = null | number | bigint | string | Uint8Array;

/** The four methods of the `window.SQLite` contract. */
export type StatementMethod = 'Execute' | 'ExecuteJson' | 'ExecuteNonQuery' | 'ExecuteInsert';

/**
 * Coerce a JS value into something node:sqlite can bind.
 *
 * Node:sqlite accepts only null / number / bigint / string / Uint8Array and
 * throws on anything else. System.Data.SQLite is more forgiving, and the data
 * layer relies on that: optional VRChat API fields arrive as `undefined`, and
 * flags are passed as booleans.
 */
export function coerceParameter(value: unknown): BindValue {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string' || typeof value === 'bigint') {
        return value;
    }
    if (value instanceof Uint8Array) {
        return value;
    }
    if (value instanceof Date) {
        // Matches what the data layer already does at its call sites
        // (`new Date().toJSON()`).
        return value.toJSON();
    }
    // Deliberately not stringified: an object here is a bug at the call site,
    // and System.Data.SQLite would reject it too.
    throw new TypeError(`Cannot bind value of type ${Object.prototype.toString.call(value)} to a SQLite parameter`);
}

/**
 * `args` arrives either as a plain object (CEF path) or a Map (Electron path);
 * `src/services/sqlite.js` builds the Map itself when `LINUX` is true.
 *
 * @returns Undefined when there is nothing to bind
 */
export function normaliseArgs(args: SQLiteArgs): Record<string, BindValue> | undefined {
    if (args === null || args === undefined) {
        return undefined;
    }
    const entries = args instanceof Map ? [...args.entries()] : Object.entries(args);
    if (entries.length === 0) {
        return undefined;
    }
    const out: Record<string, BindValue> = {};
    for (const [key, value] of entries) {
        out[key] = coerceParameter(value);
    }
    return out;
}

/** How long a connection waits for a lock held by another, as `Dotnet/SQLite.cs` does. */
export const BUSY_TIMEOUT_MS = 5000;

/** Opens a connection with the pragmas every server connection uses. */
export function openConnection(location: string, { readOnly = false }: { readOnly?: boolean } = {}): DatabaseSync {
    const db = new DatabaseSync(location, { readOnly });
    try {
        // Mirrors the connection string in Dotnet/SQLite.cs:37.
        db.exec('PRAGMA locking_mode=NORMAL');
        db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
        if (!readOnly) {
            db.exec('PRAGMA journal_mode=WAL');
        }
        // An acknowledged write must survive a power loss, which NORMAL under
        // WAL does not guarantee. FULL is the build's default today; setting
        // it keeps a future runtime from changing that.
        db.exec('PRAGMA synchronous=FULL');
    } catch (err) {
        // A file that is not a database fails here; leave no handle open on it.
        db.close();
        throw err;
    }
    return db;
}

/**
 * Runs one statement the way `method` of `Dotnet/SQLite.cs` does.
 *
 * @param statement Prepared from the statement's SQL; `prepare()` rejects multi-statement SQL, which the data layer
 *   does not use
 * @param params Already coerced ({@link normaliseArgs})
 */
export function runStatement(
    statement: StatementSync,
    method: StatementMethod,
    params: Record<string, BindValue> | undefined
): unknown {
    statement.setAllowUnknownNamedParameters(true);
    if (method === 'Execute' || method === 'ExecuteJson') {
        // Rows as positional arrays: callers index `row[0]`, and object rows
        // would collapse duplicate column names in joins.
        statement.setReturnArrays(true);
        const rows = params ? statement.all(params as any) : statement.all();
        return method === 'ExecuteJson' ? JSON.stringify(rows) : rows;
    }
    const result = params ? statement.run(params as any) : statement.run();
    const changes = Number(result.changes ?? 0);
    if (method === 'ExecuteNonQuery') {
        return changes;
    }
    // The new row id when a row was actually inserted, 0 when `INSERT OR
    // IGNORE` skipped it.
    return changes > 0 ? Number(result.lastInsertRowid) : 0;
}
