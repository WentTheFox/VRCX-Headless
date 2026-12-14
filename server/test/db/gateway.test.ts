/**
 * The gateway in front of the writer worker, on a real worker and a temp
 * file: who owns a transaction, what waits for it, when a silent owner is
 * rolled back, and which statement goes next.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Gateway, ShutdownError, STALLED_MESSAGE, UNSCOPED_BEGIN_MESSAGE } from '../../src/db/gateway.ts';
import { runAsSeparateCaller, runInLane, Scope, scopeDatabaseCalls } from '../../src/db/scopes.ts';
import { startWriterWorker, type WriterClient } from '../../src/db/writer-client.ts';

/** About 85 ms per million rows on a desktop CPU; this one runs well past the test's stall limit. */
const SLOW_SQL =
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 8000000) SELECT count(*) FROM c';

let dir: string;
let writer: WriterClient;
let gateway: Gateway;

async function open(options: ConstructorParameters<typeof Gateway>[1] = {}) {
    writer = await startWriterWorker(path.join(dir, 'VRCX.sqlite3'), {
        fence: new Int32Array(new SharedArrayBuffer(4))
    });
    gateway = new Gateway(writer, { monitor: false, ...options });
    await gateway.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
}

/** Runs `fn` as a caller of its own. */
const asCaller = <T>(fn: () => T): T => runAsSeparateCaller(fn);

const insert = (v: string) => gateway.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': v });

async function values(): Promise<string[]> {
    return (await gateway.Execute('SELECT v FROM t ORDER BY id')).map((row) => row[0]);
}

/** Whether `promise` has settled by the time the event loop has turned a few times. */
async function settledSoon(promise: Promise<unknown>, ms = 50): Promise<boolean> {
    let settled = false;
    promise.then(
        () => (settled = true),
        () => (settled = true)
    );
    await new Promise((resolve) => setTimeout(resolve, ms));
    return settled;
}

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-gateway-'));
});

afterEach(async () => {
    await gateway?.close().catch(() => {});
    gateway = undefined;
    rmSync(dir, { recursive: true, force: true });
});

describe('the window.SQLite contract', () => {
    beforeEach(() => open());

    it('resolves with what the in-process shim returns', async () => {
        expect(await gateway.ExecuteInsert('INSERT INTO t (v) VALUES (@v)', new Map([['@v', 'a']]))).toBe(1);
        expect(await gateway.ExecuteNonQuery("UPDATE t SET v = 'b'")).toBe(1);
        expect(await gateway.Execute('SELECT id, v FROM t')).toEqual([[1, 'b']]);
        expect(await gateway.ExecuteJson('SELECT id, v FROM t')).toBe('[[1,"b"]]');
    });

    it("rejects with the driver's own error text", async () => {
        await expect(gateway.Execute('SELECT * FROM nope')).rejects.toThrow(/^no such table: nope$/);
    });

    it('refuses a value it cannot bind at once', async () => {
        await expect(gateway.Execute('SELECT @v', { '@v': { a: 1 } })).rejects.toThrow(TypeError);
    });
});

describe('transaction ownership', () => {
    beforeEach(() => open());

    it("holds a second caller's statement until the open transaction closes, and keeps it out of it", async () => {
        let other: Promise<number>;
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('owner');
            other = asCaller(() => insert('other'));
            expect(await settledSoon(other)).toBe(false);
            await gateway.ExecuteNonQuery('ROLLBACK');
        });
        await other;
        expect(await values()).toEqual(['other']);
    });

    it("makes a second caller's BEGIN wait rather than fail", async () => {
        let second: Promise<void>;
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            second = asCaller(async () => {
                await gateway.ExecuteNonQuery('BEGIN');
                await insert('second');
                await gateway.ExecuteNonQuery('COMMIT');
            });
            await insert('first');
            expect(await settledSoon(second)).toBe(false);
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await second;
        expect(await values()).toEqual(['first', 'second']);
    });

    it('keeps going after a caller sends a second BEGIN without awaiting the first', async () => {
        await asCaller(async () => {
            const first = gateway.ExecuteNonQuery('BEGIN');
            const second = gateway.ExecuteNonQuery('BEGIN');
            await first;
            await expect(second).rejects.toThrow('cannot start a transaction within a transaction');
            await insert('after');
            await gateway.ExecuteNonQuery('COMMIT');
        });
        expect(await asCaller(() => insert('other'))).toBe(1);
        await gateway.idle();
        expect(await values()).toEqual(['after', 'other']);
    });

    it("keeps another caller's write out of the owner's next transaction begun behind an unanswered COMMIT", async () => {
        let other: Promise<number>;
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('first');
            other = asCaller(() => insert('other'));
            // Neither awaited: the next BEGIN is queued while the COMMIT is in flight.
            const committed = gateway.ExecuteNonQuery('COMMIT');
            const begun = gateway.ExecuteNonQuery('BEGIN');
            await committed;
            await begun;
            await insert('discarded');
            await gateway.ExecuteNonQuery('ROLLBACK');
        });
        expect(await other).toBe(1);
        expect(await values()).toEqual(['first', 'other']);
    });

    it("fails the owner's own second BEGIN as SQLite does", async () => {
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await expect(gateway.ExecuteNonQuery('BEGIN')).rejects.toThrow(
                'cannot start a transaction within a transaction'
            );
            await gateway.ExecuteNonQuery('COMMIT');
        });
        expect(gateway.inTransaction).toBe(false);
    });

    it('lets every caller into a transaction whose owner is not known', async () => {
        await asCaller(() => gateway.ExecuteNonQuery('SAVEPOINT s1'));
        expect(gateway.inTransaction).toBe(true);
        // Joins it instead of waiting: nobody is known to own it.
        expect(await asCaller(() => insert('inside'))).toBe(1);
        await asCaller(() => gateway.ExecuteNonQuery('ROLLBACK TO s1'));
        await asCaller(() => gateway.ExecuteNonQuery('RELEASE s1'));
        expect(await values()).toEqual([]);
    });

    it('runs a statement that arrives while a BEGIN waits for the ones in flight after the transaction', async () => {
        const slow = asCaller(() => gateway.Execute(SLOW_SQL));
        let late: Promise<number>;
        const owner = asCaller(async () => {
            const begun = gateway.ExecuteNonQuery('BEGIN');
            // Arrives after the BEGIN, while the slow statement is still in flight.
            late = asCaller(() => insert('late'));
            await begun;
            await insert('owner');
            await gateway.ExecuteNonQuery('ROLLBACK');
        });
        await Promise.all([slow, owner, late]);
        expect(await values()).toEqual(['late']);
    });

    it('treats a statement from a call that has already returned as a separate caller', async () => {
        let late: Promise<number>;
        const facade = {
            async leaveSomethingBehind() {
                // Outlives the call: by the time it runs, the call's scope is closed.
                late = new Promise((resolve, reject) =>
                    setTimeout(() => {
                        insert('late').then(resolve, reject);
                    }, 10)
                );
            }
        };
        scopeDatabaseCalls(facade);
        await facade.leaveSomethingBehind();
        expect(await late).toBe(1);
        expect(await asCaller(() => insert('joined'))).toBe(1);
        expect(await values()).toEqual(['late', 'joined']);
    });

    it('refuses a BEGIN with no live scope, which no caller could be told apart in', async () => {
        let lateBegin: Promise<number>;
        const facade = {
            async leaveSomethingBehind() {
                lateBegin = new Promise((resolve, reject) =>
                    setTimeout(() => {
                        gateway.ExecuteNonQuery('BEGIN').then(resolve, reject);
                    }, 10)
                );
            }
        };
        scopeDatabaseCalls(facade);
        await facade.leaveSomethingBehind();
        await expect(lateBegin).rejects.toThrow(UNSCOPED_BEGIN_MESSAGE);
        await expect(gateway.ExecuteNonQuery('BEGIN IMMEDIATE')).rejects.toThrow(UNSCOPED_BEGIN_MESSAGE);
        expect(gateway.inTransaction).toBe(false);
        expect(await asCaller(() => insert('after'))).toBe(1);
        expect(await values()).toEqual(['after']);
    });
});

describe('stalled transactions', () => {
    it('does not roll back an owner whose statement is still running', async () => {
        await open({ stallMs: 150 });
        let other: Promise<number>;
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            other = asCaller(() => insert('other'));
            // Longer than the stall limit, while another caller waits.
            await gateway.Execute(SLOW_SQL);
            await insert('owner');
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await other;
        expect(await values()).toEqual(['owner', 'other']);
    });

    it('rolls back an owner silent after a reply while others wait, and fails its COMMIT', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await open({ stallMs: 150 });
            let other: Promise<number>;
            await asCaller(async () => {
                await gateway.ExecuteNonQuery('BEGIN');
                await insert('owner');
                other = asCaller(() => insert('other'));
                await new Promise((resolve) => setTimeout(resolve, 400));
                await expect(gateway.ExecuteNonQuery('COMMIT')).rejects.toThrow(STALLED_MESSAGE);
                // Its own ROLLBACK is a no-op.
                expect(await gateway.ExecuteNonQuery('ROLLBACK')).toBe(0);
            });
            await other;
            expect(await values()).toEqual(['other']);
            expect(errors).toHaveBeenCalledWith(expect.stringMatching(/Rolled it back/));
        } finally {
            errors.mockRestore();
        }
    });

    it("fails a call's own transaction with the stall's error, and never sends its COMMIT", async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await open({ stallMs: 150 });
            let other: Promise<number>;
            const outcome = gateway.runInTransaction(new Scope('interactive'), async () => {
                await insert('owner');
                other = asCaller(() => insert('other'));
                await new Promise((resolve) => setTimeout(resolve, 400));
            });
            await expect(outcome).rejects.toThrow(STALLED_MESSAGE);
            await other;
            expect(await values()).toEqual(['other']);
        } finally {
            errors.mockRestore();
        }
    });

    it("counts the owner's statement sent while its BEGIN is still in flight as activity", async () => {
        await open({ stallMs: 150 });
        let other: Promise<number>;
        await asCaller(async () => {
            const begun = gateway.ExecuteNonQuery('BEGIN');
            // Not awaited: posted while the BEGIN is still in flight, and longer than the stall limit.
            const slow = gateway.Execute(SLOW_SQL);
            other = asCaller(() => insert('other'));
            await begun;
            await slow;
            await insert('owner');
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await other;
        expect(await values()).toEqual(['owner', 'other']);
    });

    it('leaves a silent owner alone while nobody waits', async () => {
        await open({ stallMs: 50 });
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('owner');
            await new Promise((resolve) => setTimeout(resolve, 150));
            await gateway.ExecuteNonQuery('COMMIT');
        });
        expect(await values()).toEqual(['owner']);
    });
});

describe('priority and flow', () => {
    it('posts an interactive statement before the background ones still held', async () => {
        await open();
        const background = Array.from({ length: 100 }, (_, i) => asCaller(() => insert(`b${i}`)));
        const interactive = runAsSeparateCaller(() => insert('interactive'), { lane: 'interactive' });
        await Promise.all([...background, interactive]);
        const order = await values();
        // At most the statements already in flight, and the one posted with it, ran first.
        expect(order.indexOf('interactive')).toBeLessThanOrEqual(5);
        expect(order.filter((v) => v.startsWith('b'))).toEqual(Array.from({ length: 100 }, (_, i) => `b${i}`));
    });

    it('keeps the order statements of one scope were issued in, whatever their lane', async () => {
        await open();
        const noise = Array.from({ length: 20 }, (_, i) => asCaller(() => insert(`n${i}`)));
        const own = asCaller(() => {
            const first = Array.from({ length: 10 }, (_, i) => insert(`s${i}`));
            const last = runInLane('interactive', () => insert('s-last'));
            return Promise.all([...first, last]);
        });
        await Promise.all([...noise, own]);
        const order = await values();
        const mine = order.filter((v) => v.startsWith('s'));
        expect(mine).toEqual([...Array.from({ length: 10 }, (_, i) => `s${i}`), 's-last']);
    });

    it('writes a binary value as it was when queued, whatever the caller does to its buffer afterwards', async () => {
        await open({ maxInFlight: 1 });
        await gateway.exec('CREATE TABLE b (data BLOB)');
        const slow = gateway.Execute(SLOW_SQL);
        const buffer = Buffer.from([1, 2, 3]);
        const write = gateway.ExecuteNonQuery('INSERT INTO b (data) VALUES (@data)', { '@data': buffer });
        // Still held behind the slow statement: reuse the buffer.
        buffer.fill(9);
        await Promise.all([slow, write]);
        const [[stored]] = await gateway.Execute('SELECT data FROM b');
        expect([...stored]).toEqual([1, 2, 3]);
    });

    it('keeps at most maxInFlight statements posted to the worker', async () => {
        await open({ maxInFlight: 2 });
        let posted = 0;
        let most = 0;
        const post = writer.post.bind(writer);
        writer.post = (call) => {
            posted += 1;
            most = Math.max(most, posted);
            return post(call).finally(() => {
                posted -= 1;
            });
        };
        await Promise.all(Array.from({ length: 30 }, (_, i) => asCaller(() => insert(`v${i}`))));
        expect(most).toBe(2);
        expect(gateway.stats()).toMatchObject({ queueDepth: 0, inFlight: 0 });
        expect(gateway.stats().lanes.background.statements).toBeGreaterThanOrEqual(30);
    });

    it('refuses new statements after stopAccepting, and close waits for those held', async () => {
        await open();
        const held = Array.from({ length: 20 }, (_, i) => asCaller(() => insert(`h${i}`)));
        gateway.stopAccepting();
        await expect(insert('refused')).rejects.toBeInstanceOf(ShutdownError);
        await gateway.close();
        await Promise.all(held);
        gateway = undefined;
    });

    it('fails what is in flight when the worker goes away', async () => {
        await open();
        const pending = asCaller(() => gateway.Execute(SLOW_SQL));
        // Handled now: it rejects while the close below is still awaited.
        pending.catch(() => {});
        await writer.close(0);
        await expect(pending).rejects.toThrow(/terminated/);
        await expect(insert('after')).rejects.toThrow(/writer is gone/);
        gateway = undefined;
    });

    it('fails everything held, and stops, when the worker dies with a transaction open', () => {
        // In a child process with a hard timeout: the failure this guards
        // against spins the event loop, so no timer in this process could end it.
        const url = (file: string) => pathToFileURL(path.join(import.meta.dirname, file)).href;
        const script = `
            import { startWriterWorker } from ${JSON.stringify(url('../../src/db/writer-client.ts'))};
            import { Gateway } from ${JSON.stringify(url('../../src/db/gateway.ts'))};
            import { runAsSeparateCaller } from ${JSON.stringify(url('../../src/db/scopes.ts'))};
            const writer = await startWriterWorker(${JSON.stringify(path.join(dir, 'crash.sqlite3'))}, {
                fence: new Int32Array(new SharedArrayBuffer(4)),
                workerUrl: new URL(${JSON.stringify(url('../fixtures/crashing-writer-worker.ts'))})
            });
            const gateway = new Gateway(writer, { monitor: false, stallMs: 100 });
            await gateway.exec('CREATE TABLE t (v TEXT)');
            const results = {};
            await runAsSeparateCaller(async () => {
                await gateway.ExecuteNonQuery('BEGIN');
                await gateway.ExecuteNonQuery("INSERT INTO t VALUES ('owner')");
                const other = runAsSeparateCaller(() => gateway.ExecuteNonQuery("INSERT INTO t VALUES ('other')"));
                await gateway.Execute('CRASH').catch((err) => (results.crash = err.message));
                results.other = await other.then(() => 'ran', (err) => err.message);
            });
            await gateway.idle();
            results.after = await gateway.Execute('SELECT 1').then(() => 'ran', (err) => err.message);
            console.log(JSON.stringify(results));
            process.exit(0);
        `;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            timeout: 15_000,
            encoding: 'utf8',
            env: { ...process.env, VRCX_LOG_LEVEL: 'error' }
        });
        expect(result.signal, result.stderr).toBeNull();
        expect(result.status, result.stderr).toBe(0);
        const results = JSON.parse(result.stdout.trim().split('\n').at(-1));
        expect(results.crash).toMatch(/exited/);
        expect(results.other).toMatch(/writer is gone/);
        expect(results.after).toMatch(/writer is gone/);
    }, 20_000);
});

describe('afterCommit', () => {
    beforeEach(() => open());

    /** Holds the worker's reply to the next `COMMIT` until `release` is called. */
    function holdCommitReply() {
        let release: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const post = writer.post.bind(writer);
        writer.post = (call) =>
            call.kind === 'statement' && call.sql === 'COMMIT'
                ? post(call).then(async (reply) => {
                      await held;
                      return reply;
                  })
                : post(call);
        return () => release();
    }

    it("runs a call's callbacks in order once the worker has answered its COMMIT", async () => {
        const release = holdCommitReply();
        const ran: string[] = [];
        const outcome = gateway.runInTransaction(new Scope('interactive'), async () => {
            await insert('a');
            gateway.afterCommit(() => ran.push(`first, in a transaction: ${String(gateway.inTransaction)}`));
            gateway.afterCommit(() => ran.push('second'));
        });
        expect(await settledSoon(outcome)).toBe(false);
        expect(ran).toEqual([]);
        release();
        await outcome;
        expect(ran).toEqual(['first, in a transaction: false', 'second']);
        expect(await values()).toEqual(['a']);
    });

    it('drops them when the call fails and its transaction rolls back', async () => {
        const ran: string[] = [];
        const outcome = gateway.runInTransaction(new Scope('interactive'), async () => {
            await insert('a');
            gateway.afterCommit(() => ran.push('rolled back'));
            throw new Error('the method failed');
        });
        await expect(outcome).rejects.toThrow('the method failed');
        expect(ran).toEqual([]);
        expect(await values()).toEqual([]);
    });

    it('drops them when beforeCommit fails', async () => {
        const ran: string[] = [];
        const outcome = gateway.runInTransaction(
            new Scope('interactive'),
            async () => {
                await insert('a');
                gateway.afterCommit(() => ran.push('rolled back'));
            },
            {
                beforeCommit: () => gateway.ExecuteNonQuery('INSERT INTO no_such_table VALUES (1)')
            }
        );
        await expect(outcome).rejects.toThrow('no such table: no_such_table');
        expect(ran).toEqual([]);
        expect(await values()).toEqual([]);
    });

    it('drops them when the COMMIT fails', async () => {
        await gateway.exec('PRAGMA foreign_keys = ON');
        await gateway.exec('CREATE TABLE child (parent INTEGER REFERENCES t (id) DEFERRABLE INITIALLY DEFERRED)');
        const ran: string[] = [];
        const outcome = gateway.runInTransaction(new Scope('interactive'), async () => {
            await gateway.ExecuteNonQuery('INSERT INTO child (parent) VALUES (999)');
            gateway.afterCommit(() => ran.push('not committed'));
        });
        await expect(outcome).rejects.toThrow(/FOREIGN KEY constraint failed/);
        expect(ran).toEqual([]);
        expect(gateway.inTransaction).toBe(false);
        expect(await gateway.Execute('SELECT count(*) FROM child')).toEqual([[0]]);
    });

    it('drops them when the stall rule rolls the transaction back', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await gateway.close();
            rmSync(dir, { recursive: true, force: true });
            dir = mkdtempSync(path.join(tmpdir(), 'vrcx-gateway-'));
            await open({ stallMs: 150 });
            const ran: string[] = [];
            let other: Promise<number>;
            const outcome = gateway.runInTransaction(new Scope('interactive'), async () => {
                await insert('owner');
                gateway.afterCommit(() => ran.push('stalled'));
                other = asCaller(() => insert('other'));
                await new Promise((resolve) => setTimeout(resolve, 400));
            });
            await expect(outcome).rejects.toThrow(STALLED_MESSAGE);
            await other;
            expect(ran).toEqual([]);
            expect(await values()).toEqual(['other']);
        } finally {
            errors.mockRestore();
        }
    });

    it("keeps them through a savepoint's ROLLBACK TO, since the call goes on", async () => {
        const ran: string[] = [];
        await gateway.runInTransaction(new Scope('interactive'), async () => {
            await insert('kept');
            gateway.afterCommit(() => ran.push('committed'));
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('undone');
            await gateway.ExecuteNonQuery('ROLLBACK');
        });
        expect(ran).toEqual(['committed']);
        expect(await values()).toEqual(['kept']);
    });

    it("outside a transaction, runs once the scope's statements so far have settled", async () => {
        const ran: string[] = [];
        let pending: Promise<number>;
        await asCaller(async () => {
            // Not awaited, as many upstream methods do.
            pending = gateway.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': 'late' });
            gateway.afterCommit(() => ran.push('settled'));
            expect(ran).toEqual([]);
            await pending;
        });
        // `settled` waits a turn with nothing outstanding before it answers.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(ran).toEqual(['settled']);
    });

    it('outside a transaction, drops it when one of those statements failed', async () => {
        const ran: string[] = [];
        await asCaller(async () => {
            const failed = gateway.ExecuteNonQuery('INSERT INTO no_such_table VALUES (1)');
            gateway.afterCommit(() => ran.push('failed'));
            await failed.catch(() => {});
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ran).toEqual([]);
    });

    it('outside a transaction, drops it when one of those statements failed before it was called', async () => {
        const ran: string[] = [];
        await asCaller(async () => {
            await gateway.ExecuteNonQuery('INSERT INTO no_such_table VALUES (1)').catch(() => {});
            // The failed statement has settled and left the scope's pending set.
            gateway.afterCommit(() => ran.push('failed earlier'));
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ran).toEqual([]);
    });

    it('with no scope at all, runs at once, and a callback that throws is logged, not thrown', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const ran: string[] = [];
            gateway.afterCommit(() => {
                throw new Error('the callback failed');
            });
            gateway.afterCommit(() => ran.push('next'));
            expect(ran).toEqual(['next']);
        } finally {
            errors.mockRestore();
        }
    });
});
