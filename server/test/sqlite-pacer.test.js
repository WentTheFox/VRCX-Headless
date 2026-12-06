/**
 * `window.SQLite` is time-sliced (server/src/shims/sqlite-pacer.js): upstream
 * loops fire one database call per friend without yielding, and behind
 * `node:sqlite` such a loop held the event loop for 11.8 s at login on a
 * 2,000-friend account. The clock is injected so the slicing is deterministic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PacedSQLite } from '../src/shims/sqlite-pacer.js';
import { SQLiteShim } from '../src/shims/sqlite.js';

/** Every read of the clock moves it on by `step` ms. */
function steppingClock(step) {
    let t = 0;
    return () => (t += step);
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe('PacedSQLite', () => {
    /** @type {SQLiteShim} */
    let shim;

    beforeEach(() => {
        shim = new SQLiteShim().open(':memory:');
        shim.ExecuteNonQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)');
    });

    afterEach(() => {
        shim.close();
    });

    it('runs statements at once while the turn has time left, as before', () => {
        const paced = new PacedSQLite(shim, { now: () => 0 });
        expect(paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (1)')).toBe(1);
        expect(paced.ExecuteInsert('INSERT INTO t (v) VALUES (2)')).toBe(2);
        expect(paced.Execute('SELECT v FROM t ORDER BY id')).toEqual([[1], [2]]);
        expect(paced.ExecuteJson('SELECT COUNT(*) FROM t')).toBe('[[2]]');
        expect(paced.pending).toBe(0);
    });

    it('slices a loop that runs past the budget, in order, across several turns', async () => {
        const paced = new PacedSQLite(shim, { budgetMs: 50, now: steppingClock(10) });
        const results = [];
        // An upstream-style loop: one write per item, nothing awaited.
        for (let i = 0; i < 40; i += 1) {
            results.push(paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': i }));
        }
        // A read issued after the writes must see every one of them.
        const read = paced.Execute('SELECT v FROM t ORDER BY id');

        expect(results.some((r) => r instanceof Promise)).toBe(true);
        expect(paced.pending).toBeGreaterThan(0);

        let turns = 0;
        while (paced.pending > 0) {
            await nextTurn();
            turns += 1;
        }
        expect(turns).toBeGreaterThan(1);
        expect(await Promise.all(results)).toEqual(Array(40).fill(1));
        expect(await read).toEqual(Array.from({ length: 40 }, (_, i) => [i]));
    });

    it('rejects a queued statement that fails, and keeps going', async () => {
        const paced = new PacedSQLite(shim, { budgetMs: 0, now: steppingClock(1) });
        paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (1)');
        const bad = paced.ExecuteNonQuery('INSERT INTO missing (v) VALUES (1)');
        const good = paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (2)');
        await expect(bad).rejects.toThrow(/no such table: missing/);
        expect(await good).toBe(1);
    });

    it('never splits a transaction, even far past the budget', async () => {
        const paced = new PacedSQLite(shim, { budgetMs: 0, now: steppingClock(100) });
        paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (0)'); // uses up the turn
        const calls = [paced.ExecuteNonQuery('BEGIN')];
        for (let i = 1; i <= 5; i += 1) {
            calls.push(paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': i }));
        }
        calls.push(paced.ExecuteNonQuery('COMMIT'));
        // Another caller, after the transaction.
        calls.push(paced.ExecuteNonQuery('BEGIN'));
        calls.push(paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (6)'));
        calls.push(paced.ExecuteNonQuery('COMMIT'));

        await nextTurn();
        await nextTurn();
        // The first transaction was run whole in one slice.
        expect(shim.Execute('SELECT COUNT(*) FROM t')[0][0]).toBeGreaterThanOrEqual(6);
        expect(shim.inTransaction).toBe(false);

        await Promise.all(calls);
        expect(shim.Execute('SELECT v FROM t ORDER BY id')).toEqual([[0], [1], [2], [3], [4], [5], [6]]);
    });

    it('runs statements at once while a transaction is open', async () => {
        const paced = new PacedSQLite(shim, { budgetMs: 0, now: steppingClock(100) });
        paced.ExecuteNonQuery('SELECT 1'); // uses up the turn
        await nextTurn();
        await nextTurn();
        expect(paced.ExecuteNonQuery('BEGIN')).not.toBeInstanceOf(Promise);
        // Past the budget, but inside the transaction: still immediate.
        expect(paced.ExecuteNonQuery('INSERT INTO t (v) VALUES (1)')).toBe(1);
        expect(paced.ExecuteNonQuery('COMMIT')).not.toBeInstanceOf(Promise);
        expect(paced.pending).toBe(0);
        expect(shim.Execute('SELECT v FROM t')).toEqual([[1]]);
    });
});
