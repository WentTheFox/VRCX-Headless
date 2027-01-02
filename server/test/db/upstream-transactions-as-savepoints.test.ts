/**
 * Upstream's three methods that issue their own `BEGIN`/`COMMIT`
 * (`replaceActivitySessionsV2`, `appendActivitySessionsV2`,
 * `saveMutualGraphSnapshot`) run unmodified inside the transaction
 * `Gateway.runInTransaction` opens for a call, through the real gateway and
 * writer worker. Their transaction statements become a savepoint:
 *
 * | upstream   | sent                              |
 * | ---------- | --------------------------------- |
 * | `BEGIN`    | `SAVEPOINT x`                     |
 * | `COMMIT`   | `RELEASE x`                       |
 * | `ROLLBACK` | `ROLLBACK TO x`, then `RELEASE x` |
 *
 * When an error has already ended the outer transaction, upstream's
 * `ROLLBACK` is not sent at all: `ROLLBACK TO` would fail with "no such
 * savepoint", and upstream would throw that instead of the error that caused
 * it. One savepoint is open at a time.
 *
 * A call whose statements failed is rolled back as a whole, so what a
 * savepoint's `ROLLBACK` kept is checked inside the transaction, before it
 * ends.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { openConnection } from '../../src/db/driver.ts';
import { Gateway } from '../../src/db/gateway.ts';
import { rewriteForSavepoint, transactionStatement } from '../../src/db/savepoint.ts';
import { runAsSeparateCaller, Scope } from '../../src/db/scopes.ts';
import { startWriterWorker, type WriterClient } from '../../src/db/writer-client.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const FRIEND = 'usr_aaaaaaaa-0000-0000-0000-000000000001';

const TRANSACTION_SQL = /^\s*(SAVEPOINT|RELEASE|ROLLBACK|BEGIN|COMMIT)\b/i;

let dir: string;
let databasePath: string;
let handle: DatabaseHandle;
let gateway: Gateway;
let prefix: string;

/** The transaction statements the gateway posted to the worker, in order. */
let sent: string[];
let writer: WriterClient;
/** Statements the recording worker answers with a failure instead of running */
let failing: RegExp | null;

/**
 * Runs `fn` as one call in a transaction of its own: committed when `fn`
 * resolves and none of its statements failed, rolled back otherwise.
 */
function inOuterTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return gateway.runInTransaction(new Scope('interactive'), fn);
}

const sessionsTable = () => `${prefix}_activity_sessions_v2`;

async function sessions(): Promise<[number, number][]> {
    return (await gateway.Execute(`SELECT start_at, end_at FROM ${sessionsTable()} ORDER BY start_at`)) as any;
}

async function mutualLinks(): Promise<[string, string][]> {
    return (await gateway.Execute(
        `SELECT friend_id, mutual_id FROM ${prefix}_mutual_graph_links ORDER BY friend_id, mutual_id`
    )) as any;
}

async function markers(): Promise<string[]> {
    return (await gateway.Execute('SELECT v FROM outer_marker ORDER BY rowid')).map((row) => row[0]);
}

const mark = (v: string) => gateway.ExecuteNonQuery('INSERT INTO outer_marker (v) VALUES (@v)', { '@v': v });

const session = (start: number, end = start + 10) => ({ start, end, isOpenTail: false, sourceRevision: 'r' });

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-savepoints-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
    handle = await openDatabase({ databasePath, create: true, connection: 'worker' });
    await migrate(handle, { userId: USER_ID });
    prefix = handle.dbVars.userPrefix;
    await handle.close();
    // A gateway of the test's own, over a worker whose posts are recorded.
    sent = [];
    failing = null;
    const worker = await startWriterWorker(databasePath);
    writer = {
        post(call) {
            if (call.kind === 'statement' && TRANSACTION_SQL.test(call.sql)) {
                sent.push(call.sql);
            }
            if (call.kind === 'statement' && failing?.test(call.sql)) {
                return Promise.resolve({ id: 0, ok: false, message: 'injected failure', inTransaction: true });
            }
            return worker.post(call);
        },
        close: (deadlineMs) => worker.close(deadlineMs),
        onExit: (callback) => worker.onExit(callback),
        get pending() {
            return worker.pending;
        }
    };
    gateway = new Gateway(writer, { monitor: false });
    globalThis.SQLite = gateway;
    await gateway.exec('CREATE TABLE outer_marker (v TEXT NOT NULL)');
    // Committed before each test, outside any outer transaction.
    await handle.database.replaceActivitySessionsV2(USER_ID, [session(100), session(200)]);
    await handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_old']]]), [FRIEND]);
    sent.length = 0;
});

afterEach(async () => {
    await gateway?.close().catch(() => {});
    gateway = undefined;
    handle = undefined;
    rmSync(dir, { recursive: true, force: true });
});

describe('rewriteForSavepoint', () => {
    it('rewrites exact transaction statements only', () => {
        expect(rewriteForSavepoint('BEGIN', 'x')).toEqual(['SAVEPOINT x']);
        expect(rewriteForSavepoint(' begin immediate transaction; ', 'x')).toEqual(['SAVEPOINT x']);
        expect(rewriteForSavepoint('COMMIT', 'x')).toEqual(['RELEASE x']);
        expect(rewriteForSavepoint('END TRANSACTION', 'x')).toEqual(['RELEASE x']);
        expect(rewriteForSavepoint('ROLLBACK', 'x')).toEqual(['ROLLBACK TO x', 'RELEASE x']);
        for (const sql of ['ROLLBACK TO y', 'BEGIN; DELETE FROM t', 'SELECT 1', 'BEGINNING', 'COMMITTED']) {
            expect(rewriteForSavepoint(sql, 'x')).toEqual([sql]);
            expect(transactionStatement(sql)).toBeNull();
        }
    });
});

describe('the three methods inside an outer transaction', () => {
    it('commit with the outer transaction', async () => {
        await inOuterTransaction(async () => {
            await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            await handle.database.appendActivitySessionsV2({
                userId: USER_ID,
                sessions: [session(400)],
                replaceFromStartAt: null
            });
            await handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new']]]), [FRIEND]);
            // Upstream's COMMITs released savepoints only: the outer transaction is still open.
            expect(gateway.inTransaction).toBe(true);
        });
        expect(gateway.inTransaction).toBe(false);
        expect(await sessions()).toEqual([
            [300, 310],
            [400, 410]
        ]);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_new']]);
    });

    it('commit the early exit of saveMutualGraphSnapshot with the outer transaction', async () => {
        await inOuterTransaction(async () => {
            await handle.database.saveMutualGraphSnapshot(new Map(), []);
            expect(gateway.inTransaction).toBe(true);
        });
        expect(await mutualLinks()).toEqual([]);
    });

    it('leave no row behind when the outer transaction rolls back', async () => {
        const abandoned = new Error('the outer transaction is abandoned');
        await expect(
            inOuterTransaction(async () => {
                await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
                await handle.database.appendActivitySessionsV2({
                    userId: USER_ID,
                    sessions: [session(400)],
                    replaceFromStartAt: 0
                });
                await handle.database.saveMutualGraphSnapshot(new Map(), []);
                throw abandoned;
            })
        ).rejects.toBe(abandoned);
        expect(gateway.inTransaction).toBe(false);
        expect(await sessions()).toEqual([
            [100, 110],
            [200, 210]
        ]);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
    });
});

describe("upstream's own ROLLBACK", () => {
    // Inside the transaction: the call is then rolled back as a whole, since one of its statements failed.
    it('undoes only replaceActivitySessionsV2, and the outer transaction keeps what came before', async () => {
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            // start_at is NOT NULL: the insert fails after the method's DELETE ran.
            await expect(
                handle.database.replaceActivitySessionsV2(USER_ID, [session(300), { ...session(0), start: null }])
            ).rejects.toThrow(/NOT NULL constraint failed/);
            expect(gateway.inTransaction).toBe(true);
            await mark('after');
            expect(await markers()).toEqual(['before', 'after']);
            expect(await sessions()).toEqual([
                [100, 110],
                [200, 210]
            ]);
        });
        await expect(outcome).rejects.toThrow(/NOT NULL constraint failed/);
        expect(gateway.inTransaction).toBe(false);
        expect(await markers()).toEqual([]);
    });

    it('undoes only appendActivitySessionsV2', async () => {
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await expect(
                handle.database.appendActivitySessionsV2({
                    userId: USER_ID,
                    sessions: [{ ...session(0), start: null }],
                    replaceFromStartAt: 150
                })
            ).rejects.toThrow(/NOT NULL constraint failed/);
            expect(await markers()).toEqual(['before']);
            expect(await sessions()).toEqual([
                [100, 110],
                [200, 210]
            ]);
        });
        await expect(outcome).rejects.toThrow(/NOT NULL constraint failed/);
    });

    it('undoes only saveMutualGraphSnapshot', async () => {
        // Its SQL quotes every value, so a NOT NULL cannot be forced; a trigger refuses one row instead.
        await gateway.exec(
            `CREATE TRIGGER refuse_link BEFORE INSERT ON ${prefix}_mutual_graph_links ` +
                `WHEN NEW.mutual_id = 'usr_refused' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
        );
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await expect(
                handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new', 'usr_refused']]]), [FRIEND])
            ).rejects.toThrow(/refused by the test/);
            expect(gateway.inTransaction).toBe(true);
            expect(await markers()).toEqual(['before']);
            expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
        });
        await expect(outcome).rejects.toThrow(/refused by the test/);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
    });
});

describe('an error that ends the transaction', () => {
    // SQLite may end the transaction on SQLITE_FULL or only the statement; here it ends only the statement, so
    // upstream's ROLLBACK undoes its savepoint and the caller then rolls the outer transaction back.
    it('SQLITE_FULL is reported with its own text', async () => {
        const [[pageCount]] = await gateway.Execute('PRAGMA page_count');
        await gateway.exec(`PRAGMA max_page_count=${pageCount + 2}`);
        const many = Array.from({ length: 5000 }, (_, i) => session(1000 + i));
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await handle.database.appendActivitySessionsV2({ userId: USER_ID, sessions: many });
        });
        await expect(outcome).rejects.toThrow(/database or disk is full/);
        await expect(outcome).rejects.not.toThrow(/savepoint/);
        expect(gateway.inTransaction).toBe(false);
        expect(await markers()).toEqual([]);
        expect(await sessions()).toHaveLength(2);
    });

    it('SQLITE_BUSY at the outer BEGIN IMMEDIATE is reported with its own text, and nothing runs', async () => {
        await gateway.exec('PRAGMA busy_timeout=0');
        const other = openConnection(databasePath);
        try {
            other.exec('BEGIN IMMEDIATE');
            let ran = false;
            const outcome = inOuterTransaction(async () => {
                ran = true;
                await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            });
            await expect(outcome).rejects.toThrow(/^database is locked$/);
            expect(ran).toBe(false);
            expect(gateway.inTransaction).toBe(false);
        } finally {
            other.exec('ROLLBACK');
            other.close();
        }
        expect(await sessions()).toHaveLength(2);
    });

    it('one that rolls the whole transaction back is reported with its own text, not "no such savepoint"', async () => {
        // Stands in for SQLITE_IOERR and SQLITE_NOMEM, which Node cannot inject: like them it
        // ends the transaction, and the worker's reply says `inTransaction: false`.
        await gateway.exec(
            `CREATE TRIGGER end_transaction BEFORE INSERT ON ${sessionsTable()} ` +
                `WHEN NEW.start_at = 666 BEGIN SELECT RAISE(ROLLBACK, 'the transaction ended under the method'); END`
        );
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await handle.database.appendActivitySessionsV2({ userId: USER_ID, sessions: [session(666)] });
        });
        await expect(outcome).rejects.toThrow(/^the transaction ended under the method$/);
        expect(gateway.inTransaction).toBe(false);
        expect(await markers()).toEqual([]);
        // Upstream's ROLLBACK sent nothing: a ROLLBACK TO would have failed with "no such savepoint".
        expect(sent.map((sql) => sql.replace(/upstream_\d+/, 'x'))).toEqual(['BEGIN IMMEDIATE', 'SAVEPOINT x']);
    });
});

describe('the rewrite', () => {
    it('sends SAVEPOINT and RELEASE for a commit, and ROLLBACK TO then RELEASE for a rollback', async () => {
        const outcome = inOuterTransaction(async () => {
            await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            const [committed] = sent[1].match(/upstream_\d+/);
            expect(sent).toEqual(['BEGIN IMMEDIATE', `SAVEPOINT ${committed}`, `RELEASE ${committed}`]);

            sent.length = 0;
            await expect(
                handle.database.replaceActivitySessionsV2(USER_ID, [{ ...session(0), start: null }])
            ).rejects.toThrow(/NOT NULL constraint failed/);
            const [rolledBack] = sent[0].match(/upstream_\d+/);
            expect(sent).toEqual([`SAVEPOINT ${rolledBack}`, `ROLLBACK TO ${rolledBack}`, `RELEASE ${rolledBack}`]);
            // Neither savepoint is left open inside the outer transaction.
            for (const name of [committed, rolledBack]) {
                await expect(gateway.ExecuteNonQuery(`RELEASE ${name}`)).rejects.toThrow(/no such savepoint/);
            }
            expect(gateway.inTransaction).toBe(true);
            expect(await sessions()).toEqual([[300, 310]]);
        });
        await expect(outcome).rejects.toThrow(/NOT NULL constraint failed/);
        expect(sent.at(-1)).toBe('ROLLBACK');
    });

    it("refuses a concurrent method's BEGIN while another's savepoint is open, and loses no work", async () => {
        await gateway.exec(
            `CREATE TRIGGER refuse_link BEFORE INSERT ON ${prefix}_mutual_graph_links ` +
                `WHEN NEW.mutual_id = 'usr_refused' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
        );
        const outcome = inOuterTransaction(async () => {
            const [replaced, saved] = await Promise.allSettled([
                handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]),
                handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new', 'usr_refused']]]), [FRIEND])
            ]);
            expect(replaced.status).toBe('fulfilled');
            expect(saved).toMatchObject({
                status: 'rejected',
                reason: { message: 'cannot start a transaction within a transaction' }
            });
            expect(await sessions()).toEqual([[300, 310]]);
            expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
        });
        await expect(outcome).rejects.toThrow(/^cannot start a transaction within a transaction$/);
    });

    it("refuses a failed call's later statements, so a method still running writes nothing", async () => {
        await gateway.exec(
            `CREATE TRIGGER refuse_link BEFORE INSERT ON ${prefix}_mutual_graph_links ` +
                `WHEN NEW.mutual_id = 'usr_refused' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
        );
        let replacing: Promise<unknown>;
        const outcome = inOuterTransaction(() => {
            replacing = handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            // Fails as soon as one does, while the other is still running.
            return Promise.all([
                replacing,
                handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new', 'usr_refused']]]), [FRIEND])
            ]);
        });
        await expect(outcome).rejects.toThrow(/^cannot start a transaction within a transaction$/);
        // Its DELETE came after the call had failed, and was refused rather than committed on its own.
        await expect(replacing).rejects.toThrow(/^cannot start a transaction within a transaction$/);
        await gateway.idle();
        expect(gateway.inTransaction).toBe(false);
        expect(await sessions()).toEqual([
            [100, 110],
            [200, 210]
        ]);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
    });

    it('reports the error that led to a ROLLBACK TO that fails, not its own', async () => {
        failing = /^ROLLBACK TO /;
        const outcome = inOuterTransaction(() =>
            handle.database.replaceActivitySessionsV2(USER_ID, [{ ...session(0), start: null }])
        );
        await expect(outcome).rejects.toThrow(/NOT NULL constraint failed/);
        expect(sent.some((sql) => sql.startsWith('ROLLBACK TO '))).toBe(true);
        expect(await sessions()).toHaveLength(2);
    });

    it('commits two of the methods run one after the other', async () => {
        await inOuterTransaction(async () => {
            await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            await handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new']]]), [FRIEND]);
        });
        expect(await sessions()).toEqual([[300, 310]]);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_new']]);
    });

    it('fails a COMMIT with no savepoint open, and leaves the outer transaction open', async () => {
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await expect(globalThis.SQLite.ExecuteNonQuery('COMMIT')).rejects.toThrow(
                /^cannot commit - no transaction is active$/
            );
            expect(gateway.inTransaction).toBe(true);
            expect(await markers()).toEqual(['before']);
        });
        await expect(outcome).rejects.toThrow(/^cannot commit - no transaction is active$/);
        // The stray COMMIT committed nothing.
        expect(await markers()).toEqual([]);
    });

    it('fails a ROLLBACK with no savepoint open, and leaves the outer transaction open', async () => {
        const outcome = inOuterTransaction(async () => {
            await mark('before');
            await expect(globalThis.SQLite.ExecuteNonQuery('ROLLBACK')).rejects.toThrow(
                /^cannot rollback - no transaction is active$/
            );
            expect(gateway.inTransaction).toBe(true);
            expect(await markers()).toEqual(['before']);
        });
        await expect(outcome).rejects.toThrow(/^cannot rollback - no transaction is active$/);
        expect(sent).not.toContain('ROLLBACK TO');
    });
});

describe('the outer BEGIN IMMEDIATE', () => {
    it('holds the write lock from the start', async () => {
        const other = openConnection(databasePath);
        other.exec('PRAGMA busy_timeout=0');
        const otherWrite = () => other.exec("INSERT INTO outer_marker (v) VALUES ('other')");
        try {
            await inOuterTransaction(async () => {
                // Nothing written yet by this transaction.
                expect(otherWrite).toThrow(/database is locked/);
            });
            // A deferred BEGIN, for contrast, takes no lock until its first write.
            await runAsSeparateCaller(async () => {
                await gateway.ExecuteNonQuery('BEGIN');
                expect(otherWrite).not.toThrow();
                await gateway.ExecuteNonQuery('ROLLBACK');
            });
        } finally {
            other.close();
        }
        expect(await markers()).toEqual(['other']);
    });
});
