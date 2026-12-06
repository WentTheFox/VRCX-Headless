/**
 * A real in-memory SQLite behind the two `sqliteService` methods the server's
 * own cache modules use, for tests that mock `src/services/sqlite.js`:
 *
 *     vi.mock('../../src/services/sqlite.js', async () => ({
 *         default: (await import('./helpers/memory-sqlite.js')).memorySqliteService
 *     }));
 *
 * Real SQL instead of a hand-written fake, so batched statements (`json_each`,
 * upserts) are checked for what SQLite actually does. One database per test
 * file: Vitest isolates modules per file.
 */
import { DatabaseSync } from 'node:sqlite';

import { vi } from 'vitest';

export const memoryDb = new DatabaseSync(':memory:');

/** @param {string} sql */
function prepare(sql) {
    const statement = memoryDb.prepare(sql);
    statement.setAllowUnknownNamedParameters(true);
    return statement;
}

export const memorySqliteService = {
    execute: vi.fn(async (callback, sql, params = null) => {
        const statement = prepare(sql);
        statement.setReturnArrays(true);
        (params ? statement.all(params) : statement.all()).forEach((row) => callback(row));
    }),
    executeNonQuery: vi.fn(async (sql, params = null) => {
        const statement = prepare(sql);
        return Number((params ? statement.run(params) : statement.run()).changes);
    })
};
