/**
 * The writer worker against a real file: the same rows, errors and results as
 * the in-process shim, in the order they were posted, and the shared fence.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openConnection } from '../../src/db/driver.ts';
import { StatementCache } from '../../src/db/statement-cache.ts';
import { replyError, startWriterWorker, type WriterClient } from '../../src/db/writer-client.ts';
import { errorFields, openWriter } from '../../src/db/writer.ts';
import type { WriterReply } from '../../src/db/worker-protocol.ts';
import { acquireLock, releaseLock } from '../../src/lock.ts';

/** Long enough to post more behind it while it runs. */
const SLOW_SQL =
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000) SELECT count(*) FROM c';

let dir: string;
let databasePath: string;
let writer: WriterClient | null;
let fence: Int32Array;

async function ok(call: Parameters<WriterClient['post']>[0]) {
    const reply = await writer.post(call);
    if (reply.ok === false) {
        throw replyError(reply);
    }
    return reply.result;
}

function rowCount(table: string): number {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    } finally {
        db.close();
    }
}

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-writer-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
    fence = new Int32Array(new SharedArrayBuffer(4));
    writer = await startWriterWorker(databasePath, { fence, cacheSize: 4 });
    await ok({ kind: 'exec', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, flag INTEGER)' });
});

afterEach(async () => {
    if (writer) {
        await writer.close();
        writer = null;
    }
    rmSync(dir, { recursive: true, force: true });
});

describe('writer worker statements', () => {
    it('returns rows as positional arrays', async () => {
        await ok({
            kind: 'statement',
            method: 'ExecuteNonQuery',
            sql: 'INSERT INTO t (id, name, flag) VALUES (@id, @name, @flag)',
            args: { '@id': 1, '@name': 'alice', '@flag': true }
        });
        const rows = await ok({ kind: 'statement', method: 'Execute', sql: 'SELECT id, name, flag, name FROM t' });
        expect(rows).toEqual([[1, 'alice', 1, 'alice']]);
    });

    it('ignores named parameters the statement does not use, and accepts a Map', async () => {
        const args = new Map<string, unknown>([
            ['@name', 'bob'],
            ['@unused', 'x']
        ]);
        await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql: 'INSERT INTO t (name) VALUES (@name)', args });
        expect(await ok({ kind: 'statement', method: 'Execute', sql: 'SELECT name FROM t' })).toEqual([['bob']]);
    });

    it("passes the driver's error text through unchanged", async () => {
        const missing = await writer.post({ kind: 'statement', method: 'Execute', sql: 'SELECT * FROM nope' });
        expect(missing).toMatchObject({ ok: false, message: 'no such table: nope' });

        await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql: "INSERT INTO t (name) VALUES ('a')" });
        const duplicate = await writer.post({
            kind: 'statement',
            method: 'ExecuteNonQuery',
            sql: 'INSERT INTO t (name) VALUES (@name)',
            args: { '@name': 'a' }
        });
        expect(duplicate).toMatchObject({ ok: false, message: 'UNIQUE constraint failed: t.name' });
        expect(replyError(duplicate as Extract<WriterReply, { ok: false }>)).toMatchObject({
            message: 'UNIQUE constraint failed: t.name',
            code: 'ERR_SQLITE_ERROR'
        });
    });

    it('refuses a value it cannot bind on the main thread, before posting', async () => {
        await expect(
            writer.post({ kind: 'statement', method: 'Execute', sql: 'SELECT @v', args: { '@v': { a: 1 } } })
        ).rejects.toThrow(TypeError);
        expect(writer.pending).toBe(0);
    });

    it('returns the new row id from ExecuteInsert, and 0 when INSERT OR IGNORE skipped the row', async () => {
        const sql = 'INSERT OR IGNORE INTO t (name) VALUES (@name)';
        expect(await ok({ kind: 'statement', method: 'ExecuteInsert', sql, args: { '@name': 'x' } })).toBe(1);
        expect(await ok({ kind: 'statement', method: 'ExecuteInsert', sql, args: { '@name': 'x' } })).toBe(0);
        expect(await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql, args: { '@name': 'y' } })).toBe(1);
    });

    it('keeps the order statements were posted in', async () => {
        const posts = [];
        for (let i = 0; i < 50; i++) {
            posts.push(
                writer.post({
                    kind: 'statement',
                    method: 'ExecuteInsert',
                    sql: 'INSERT INTO t (name) VALUES (@name)',
                    args: { '@name': `n${i}` }
                })
            );
        }
        const replies = await Promise.all(posts);
        expect(replies.map((reply) => (reply.ok ? reply.result : null))).toEqual(
            Array.from({ length: 50 }, (_, i) => i + 1)
        );
    });

    it('encodes ExecuteJson as JSON of what Execute returns', async () => {
        await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql: "INSERT INTO t (name, flag) VALUES ('j', 3)" });
        const sql = 'SELECT id, name, flag FROM t';
        const rows = await ok({ kind: 'statement', method: 'Execute', sql });
        expect(await ok({ kind: 'statement', method: 'ExecuteJson', sql })).toBe(JSON.stringify(rows));
    });

    it('reports whether a transaction is open after each request', async () => {
        const begin = await writer.post({ kind: 'statement', method: 'ExecuteNonQuery', sql: 'BEGIN' });
        expect(begin.inTransaction).toBe(true);
        const commit = await writer.post({ kind: 'statement', method: 'ExecuteNonQuery', sql: 'COMMIT' });
        expect(commit.inTransaction).toBe(false);
    });

    it('confirms close, and refuses requests after it', async () => {
        expect(await writer.close()).toBe('closed');
        await expect(writer.post({ kind: 'exec', sql: 'SELECT 1' })).rejects.toThrow(/closing|closed/);
        writer = null;
    });

    it('opens with the same pragmas as the in-process shim', async () => {
        expect(await ok({ kind: 'statement', method: 'Execute', sql: 'PRAGMA journal_mode' })).toEqual([['wal']]);
        expect(await ok({ kind: 'statement', method: 'Execute', sql: 'PRAGMA synchronous' })).toEqual([[2]]);
        expect(await ok({ kind: 'statement', method: 'Execute', sql: 'PRAGMA busy_timeout' })).toEqual([[5000]]);
    });

    it('fails to start with the driver error when the file cannot be opened', async () => {
        await expect(startWriterWorker(path.join(dir, 'missing', 'x.sqlite3'), { fence })).rejects.toThrow(
            /unable to open database file/
        );
    });

    it('fails to start with the same message, code and errcode as the in-process connection', async () => {
        const unopenable = path.join(dir, 'missing', 'x.sqlite3');
        const direct = (() => {
            try {
                openConnection(unopenable, { readOnly: false }).close();
                return null;
            } catch (err) {
                return err as Error & { code?: string; errcode?: number };
            }
        })();
        expect(direct).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 14 });
        const viaWorker = await startWriterWorker(unopenable, { fence }).then(
            () => null,
            (err) => err
        );
        expect(viaWorker).toBeInstanceOf(Error);
        expect({ message: viaWorker.message, code: viaWorker.code, errcode: viaWorker.errcode }).toEqual({
            message: direct.message,
            code: direct.code,
            errcode: direct.errcode
        });
    });
});

describe('openWriter, in-process', () => {
    it('runs requests and reports the transaction state, as the worker does', () => {
        const local = openWriter({ databasePath: path.join(dir, 'local.sqlite3'), readOnly: false, fence });
        expect(local.handle({ id: 1, kind: 'exec', sql: 'CREATE TABLE u (v INTEGER)' })).toMatchObject({ ok: true });
        expect(local.handle({ id: 2, kind: 'exec', sql: 'BEGIN' })).toMatchObject({ ok: true, inTransaction: true });
        expect(
            local.handle({
                id: 3,
                kind: 'statement',
                method: 'ExecuteInsert',
                sql: 'INSERT INTO u (v) VALUES (@v)',
                args: { '@v': 1 }
            })
        ).toEqual({ id: 3, ok: true, result: 1, inTransaction: true });
        Atomics.store(fence, 0, 1);
        expect(local.handle({ id: 4, kind: 'exec', sql: 'COMMIT' })).toMatchObject({
            ok: false,
            message: expect.stringMatching(/lost the database write lock/),
            inTransaction: false
        });
        expect(local.handle({ id: 5, kind: 'close' })).toMatchObject({ ok: true, inTransaction: false });
        Atomics.store(fence, 0, 0);
        const check = new DatabaseSync(path.join(dir, 'local.sqlite3'));
        expect(check.prepare('SELECT COUNT(*) AS n FROM u').get()).toEqual({ n: 0 });
        check.close();
    });

    it('rolls back a transaction left open when it is closed while fenced', () => {
        const file = path.join(dir, 'closing.sqlite3');
        const local = openWriter({ databasePath: file, readOnly: false, fence });
        local.handle({ id: 1, kind: 'exec', sql: 'CREATE TABLE u (v INTEGER)' });
        local.handle({ id: 2, kind: 'exec', sql: 'BEGIN' });
        local.handle({ id: 3, kind: 'exec', sql: 'INSERT INTO u (v) VALUES (1)' });
        Atomics.store(fence, 0, 1);
        expect(local.handle({ id: 4, kind: 'close' })).toMatchObject({ ok: true });
        expect(local.handle({ id: 5, kind: 'close' })).toMatchObject({ ok: true });
        Atomics.store(fence, 0, 0);
        const check = new DatabaseSync(file);
        expect(check.prepare('SELECT COUNT(*) AS n FROM u').get()).toEqual({ n: 0 });
        check.close();
    });

    it('refuses writes on a read-only connection with the driver text', () => {
        const local = openWriter({ databasePath, readOnly: true, fence });
        expect(local.handle({ id: 1, kind: 'exec', sql: 'INSERT INTO t (name) VALUES (1)' })).toMatchObject({
            ok: false,
            message: 'attempt to write a readonly database'
        });
        local.handle({ id: 2, kind: 'close' });
    });

    it('carries only the message of something thrown that is not an Error', () => {
        expect(errorFields('plain')).toEqual({ message: 'plain' });
    });
});

describe('StatementCache', () => {
    let db: DatabaseSync;

    beforeEach(() => {
        db = new DatabaseSync(':memory:');
    });

    afterEach(() => db.close());

    it('evicts the least recently used statement past its bound', () => {
        const cache = new StatementCache(db, 2);
        // A bound parameter list that grows with its input: one entry per length.
        const insertOf = (n: number) => `SELECT ${Array.from({ length: n }, (_, i) => `@u${i}`).join(', ')}`;
        const one = cache.prepare(insertOf(1), true);
        cache.prepare(insertOf(2), true);
        expect(cache.prepare(insertOf(1), true)).toBe(one); // now the most recent
        cache.prepare(insertOf(3), true);
        expect(cache.size).toBe(2);
        expect(cache.has(insertOf(1))).toBe(true);
        expect(cache.has(insertOf(2))).toBe(false);
        expect(cache.has(insertOf(3))).toBe(true);
    });

    it('never caches a statement without parameters', () => {
        const cache = new StatementCache(db, 2);
        const first = cache.prepare('SELECT 1', false);
        expect(cache.prepare('SELECT 1', false)).not.toBe(first);
        expect(cache.size).toBe(0);
    });

    it('caches nothing that failed to prepare', () => {
        const cache = new StatementCache(db, 2);
        expect(() => cache.prepare('SELECT * FROM nope WHERE a = @a', true)).toThrow('no such table: nope');
        expect(cache.size).toBe(0);
    });
});

describe('fence', () => {
    it('runs none of the statements already queued in the worker once set', async () => {
        const slow = writer.post({ kind: 'statement', method: 'Execute', sql: SLOW_SQL });
        const inserts = Array.from({ length: 50 }, (_, i) =>
            writer.post({
                kind: 'statement',
                method: 'ExecuteNonQuery',
                sql: 'INSERT INTO t (name) VALUES (@name)',
                args: { '@name': `q${i}` }
            })
        );
        Atomics.store(fence, 0, 1);
        await slow;
        const replies = await Promise.all(inserts);
        expect(replies.every((reply) => reply.ok === false && /lost the database write lock/.test(reply.message))).toBe(
            true
        );
        expect(rowCount('t')).toBe(0);
    });

    it('rolls back a transaction open when the fence is set, at its COMMIT', async () => {
        await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql: 'BEGIN' });
        await ok({ kind: 'statement', method: 'ExecuteNonQuery', sql: "INSERT INTO t (name) VALUES ('in-tx')" });
        Atomics.store(fence, 0, 1);
        const commit = await writer.post({ kind: 'statement', method: 'ExecuteNonQuery', sql: 'COMMIT' });
        expect(commit).toMatchObject({ ok: false, inTransaction: false });
        expect(rowCount('t')).toBe(0);
    });

    it('is set by the heartbeat thread while the main thread is blocked, before onLost runs', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const lockFence = new Int32Array(new SharedArrayBuffer(4));
            const onLost = vi.fn();
            acquireLock(databasePath, { heartbeatMs: 20, onLost, fence: lockFence });
            // Another process takes the lock over.
            writeFileSync(`${databasePath}.lock`, JSON.stringify({ pid: 1, ns: 'other', token: 'someone-else' }));
            // Block this thread: only the heartbeat thread can set the flag now.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
            expect(Atomics.load(lockFence, 0)).toBe(1);
            expect(onLost).not.toHaveBeenCalled();
            await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 5000 });
        } finally {
            releaseLock(databasePath);
            errors.mockRestore();
        }
    });
});

describe('worker exit', () => {
    it('rejects every pending request and calls onExit', async () => {
        await writer.close();
        writer = await startWriterWorker(databasePath, {
            fence,
            workerUrl: new URL('../fixtures/crashing-writer-worker.ts', import.meta.url)
        });
        const onExit = vi.fn();
        writer.onExit(onExit);
        const before = writer.post({ kind: 'statement', method: 'Execute', sql: 'SELECT 1' });
        const crash = writer.post({ kind: 'statement', method: 'Execute', sql: 'CRASH' });
        const after = writer.post({ kind: 'statement', method: 'Execute', sql: 'SELECT 2' });
        expect(await before).toMatchObject({ ok: true, result: [[1]] });
        await expect(crash).rejects.toThrow(/exited with code 3/);
        await expect(after).rejects.toThrow(/exited with code 3/);
        await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
        await expect(writer.post({ kind: 'exec', sql: 'SELECT 1' })).rejects.toThrow(/exited with code 3/);
        writer = null;
    });

    it('reports a worker that died before confirming the close as exited, not terminated', async () => {
        await writer.close();
        writer = await startWriterWorker(databasePath, {
            fence,
            workerUrl: new URL('../fixtures/crashing-writer-worker.ts', import.meta.url)
        });
        writer.onExit(() => {});
        await expect(writer.post({ kind: 'statement', method: 'Execute', sql: 'CRASH' })).rejects.toThrow(
            /exited with code 3/
        );
        expect(await writer.close()).toBe('exited');
        writer = null;
    });
});
