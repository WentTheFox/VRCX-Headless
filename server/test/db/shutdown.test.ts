/**
 * How the database closes on the way out of `serve` and `pipeline`: what is
 * queued is written within a deadline, what is left after it fails, an open
 * transaction is rolled back, a worker that does not answer is terminated,
 * and a fenced database waits for nothing.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    closeAfterFailedStart,
    openDatabase,
    quietShutdownErrors,
    settleWrites,
    shutdownDatabase
} from '../../src/db/database.ts';
import { resetFence, setFence } from '../../src/db/fence.ts';
import { Gateway, ShutdownError } from '../../src/db/gateway.ts';
import { runAsSeparateCaller } from '../../src/db/scopes.ts';
import { startWriterWorker, type WriterClient } from '../../src/db/writer-client.ts';
import { log } from '../../src/log.ts';

/** Takes most of a second: far longer than the short deadlines below. */
const SLOW_SQL =
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 8000000) SELECT count(*) FROM c';

let dir: string;
let databasePath: string;
let fence: Int32Array;
let writer: WriterClient;
let gateway: Gateway;

async function open(options: ConstructorParameters<typeof Gateway>[1] = {}) {
    fence = new Int32Array(new SharedArrayBuffer(4));
    writer = await startWriterWorker(databasePath, { fence });
    gateway = new Gateway(writer, { monitor: false, ...options });
    await gateway.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
}

const insert = (v: string) => gateway.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': v });

/** Rows in `t`, read on a fresh connection after the gateway has closed. */
function rowsOnDisk(): string[] {
    const db = new DatabaseSync(databasePath);
    try {
        return db
            .prepare('SELECT v FROM t ORDER BY id')
            .all()
            .map((row) => String(row.v));
    } finally {
        db.close();
    }
}

const outcome = (promise: Promise<unknown>) =>
    promise.then(
        () => 'ran',
        (err) => (err instanceof ShutdownError ? 'refused' : `failed: ${err?.message}`)
    );

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-shutdown-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
    vi.spyOn(log, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    await gateway?.close({ deadlineMs: 0, closeDeadlineMs: 0 }).catch(() => {});
    gateway = undefined;
    resetFence();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

describe('Gateway.close', () => {
    it('writes what is held before closing, within the deadline', async () => {
        await open({ maxInFlight: 1 });
        const writes = Array.from({ length: 50 }, (_, i) => runAsSeparateCaller(() => insert(`v${i}`)));
        await gateway.close({ deadlineMs: 5000 });
        expect(new Set(await Promise.all(writes.map(outcome)))).toEqual(new Set(['ran']));
        expect(rowsOnDisk()).toHaveLength(50);
        gateway = undefined;
    });

    it('fails what is still held at the deadline with a ShutdownError, and terminates a worker that does not answer', async () => {
        await open({ maxInFlight: 1 });
        const closeSpy = vi.spyOn(writer, 'close');
        const slow = outcome(runAsSeparateCaller(() => gateway.Execute(SLOW_SQL)));
        const held = Array.from({ length: 5 }, (_, i) => outcome(runAsSeparateCaller(() => insert(`late${i}`))));
        // Terminating the worker still waits for the statement SQLite is running.
        await gateway.close({ deadlineMs: 50, closeDeadlineMs: 50 });
        expect(new Set(await Promise.all(held))).toEqual(new Set(['refused']));
        expect(await slow).toMatch(/^failed: /);
        expect(await closeSpy.mock.results[0].value).toBe('terminated');
        expect(rowsOnDisk()).toEqual([]);
        gateway = undefined;
    });

    it('rolls back a transaction still open at the deadline', async () => {
        await open();
        let release: () => void;
        const owner = runAsSeparateCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('uncommitted');
            // Never commits in time.
            await new Promise<void>((resolve) => {
                release = resolve;
            });
        });
        await vi.waitUntil(() => gateway.inTransaction);
        const other = outcome(runAsSeparateCaller(() => insert('waiting')));
        await gateway.close({ deadlineMs: 100 });
        expect(await other).toBe('refused');
        release();
        await owner;
        expect(rowsOnDisk()).toEqual([]);
        gateway = undefined;
    });

    it("lets the open transaction's owner finish after it stops accepting", async () => {
        await open();
        let commit: () => void;
        const owner = runAsSeparateCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('in the transaction');
            await new Promise<void>((resolve) => {
                commit = resolve;
            });
            await insert('after stopAccepting');
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await vi.waitUntil(() => commit !== undefined);
        gateway.stopAccepting();
        await expect(runAsSeparateCaller(() => insert('newcomer'))).rejects.toBeInstanceOf(ShutdownError);
        const closing = gateway.close({ deadlineMs: 5000 });
        commit();
        await owner;
        await closing;
        expect(rowsOnDisk()).toEqual(['in the transaction', 'after stopAccepting']);
        gateway = undefined;
    });

    it('waits for nothing once the database is fenced', async () => {
        await open({ maxInFlight: 1 });
        const slow = outcome(runAsSeparateCaller(() => gateway.Execute(SLOW_SQL)));
        const held = Array.from({ length: 5 }, (_, i) => outcome(runAsSeparateCaller(() => insert(`f${i}`))));
        // The process's flag, which the gateway reads, and not the worker's: a held insert that reached the worker
        // would run, so only the gateway failing them itself passes.
        setFence();
        const started = Date.now();
        // Terminating the worker still waits for the SQLite step already
        // running; the generous bounds only fail if close waits for the
        // deadline instead of the fence.
        await gateway.close({ deadlineMs: 30_000, closeDeadlineMs: 50 });
        expect(Date.now() - started).toBeLessThan(15_000);
        for (const result of await Promise.all(held)) {
            expect(result).toMatch(/lost the database write lock/);
        }
        await slow;
        expect(rowsOnDisk()).toEqual([]);
        gateway = undefined;
    });
});

describe('shutdownDatabase', () => {
    it('writes what is queued and closes the worker before it resolves', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        for (let i = 0; i < 20; i += 1) {
            void handle.sql.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': `q${i}` });
        }
        await shutdownDatabase(handle);
        // The write lock may go now: the file is closed and every write is on disk.
        expect(rowsOnDisk()).toHaveLength(20);
        await expect(handle.sql.Execute('SELECT 1')).rejects.toBeInstanceOf(ShutdownError);
    });

    it('writes nothing queued once the lock is lost', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        await handle.sql.Execute(SLOW_SQL.replace('8000000', '2000000'));
        const writes = Array.from({ length: 20 }, (_, i) =>
            outcome(Promise.resolve(handle.sql.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': `x${i}` })))
        );
        await shutdownDatabase(handle, { lostLock: true });
        expect((await Promise.all(writes)).filter((result) => result === 'ran').length).toBeLessThan(20);
        resetFence();
        expect(rowsOnDisk().length).toBeLessThan(20);
    });
});

describe('closeAfterFailedStart', () => {
    it('writes what is queued and closes the worker before it releases the lock', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        for (let i = 0; i < 20; i += 1) {
            void handle.sql.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': `s${i}` });
        }
        const rowsAtRelease: number[] = [];
        await closeAfterFailedStart(handle, databasePath, (released) => {
            expect(released).toBe(databasePath);
            rowsAtRelease.push(rowsOnDisk().length);
        });
        expect(rowsAtRelease).toEqual([20]);
        await expect(handle.sql.Execute('SELECT 1')).rejects.toBeInstanceOf(ShutdownError);
    });
});

describe('settleWrites', () => {
    it('lets a write issued after an un-awaited read land before the close', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        await handle.sql.ExecuteNonQuery('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        // As upstream saves credentials after a login: read, then write, not awaited by the caller.
        void (async () => {
            await handle.sql.Execute('SELECT count(*) FROM t');
            await new Promise((resolve) => setTimeout(resolve, 20));
            await handle.sql.Execute('SELECT count(*) FROM t');
            await handle.sql.ExecuteNonQuery("INSERT INTO t (v) VALUES ('saved')");
        })();
        expect(await settleWrites(handle)).toBe(true);
        await handle.close();
        expect(rowsOnDisk()).toEqual(['saved']);
    });

    it('gives up at the deadline on work that never goes quiet', async () => {
        const handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
        const state = { running: true };
        const loop = (async () => {
            while (state.running) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- one statement after another, for ever
                await handle.sql.Execute('SELECT 1');
            }
        })();
        expect(await settleWrites(handle, { quietMs: 20, deadlineMs: 200 })).toBe(false);
        state.running = false;
        await loop;
        await handle.close();
    });
});

describe('quietShutdownErrors', () => {
    it('drops a lone ShutdownError and prints anything else', async () => {
        const printed: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void printed.push(args);
        const restore = quietShutdownErrors();
        try {
            await open();
            gateway.stopAccepting();
            // What upstream's update loop does with a refused statement.
            await gateway.Execute('SELECT 1').catch(console.error);
            const other = new Error('a real failure');
            console.error(other);
            console.error('context', new ShutdownError());
            expect(printed).toEqual([[other], ['context', expect.any(ShutdownError)]]);
        } finally {
            restore();
            console.error = original;
        }
    });
});
