/**
 * Upstream's three methods that issue their own `BEGIN`/`COMMIT`
 * (`replaceActivitySessionsV2`, `appendActivitySessionsV2`,
 * `saveMutualGraphSnapshot`) run unmodified inside an outer
 * `BEGIN IMMEDIATE` owned by the call, through the real gateway and writer
 * worker. Their transaction statements become a savepoint:
 *
 * | upstream   | sent                              |
 * | ---------- | --------------------------------- |
 * | `BEGIN`    | `SAVEPOINT x`                     |
 * | `COMMIT`   | `RELEASE x`                       |
 * | `ROLLBACK` | `ROLLBACK TO x`, then `RELEASE x` |
 *
 * `ROLLBACK TO` and `RELEASE` are two statements because the worker prepares
 * one statement at a time. When an error has already ended the outer
 * transaction, upstream's `ROLLBACK` is not sent at all: `ROLLBACK TO` would
 * fail with "no such savepoint", and upstream would throw that instead of the
 * error that caused it. One savepoint is open at a time: see
 * `savepointSQLite`.
 *
 * The rewrite is a helper here until the gateway runs every user write in one
 * transaction; these tests then move to the production version.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle, type SQLiteContract } from '../../src/db/database.ts';
import { openConnection } from '../../src/db/driver.ts';
import { Gateway } from '../../src/db/gateway.ts';
import { runAsSeparateCaller } from '../../src/db/scopes.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const FRIEND = 'usr_aaaaaaaa-0000-0000-0000-000000000001';

const BEGIN = /^\s*BEGIN\b/i;
const COMMIT = /^\s*(COMMIT|END)\b/i;
const ROLLBACK = /^\s*ROLLBACK\s*;?\s*$/i;

/** The savepoint upstream has open inside the current outer transaction, if any. */
const outerTransaction: AsyncLocalStorage<{ savepoint: string | null }> = new AsyncLocalStorage();
let nextSavepoint = 1;

/**
 * `window.SQLite` over the gateway, rewriting upstream's transaction
 * statements while an outer transaction is open in the calling context.
 *
 * One savepoint at a time per outer transaction. A savepoint stack would be
 * shared by every upstream method running concurrently in the call, so one
 * method's `COMMIT` could release another's savepoint and its `ROLLBACK` undo
 * another's work. A second `BEGIN` while a savepoint is open fails as SQLite
 * fails a `BEGIN` inside a transaction, loudly, as it does today without the
 * outer transaction. A `COMMIT` or `ROLLBACK` with no savepoint open fails the
 * same way, and never ends the outer transaction.
 *
 * @param options.sent Receives every transaction statement the rewrite sends
 */
function savepointSQLite(gateway: Gateway, { reportOriginalError = true, sent = [] as string[] } = {}): SQLiteContract {
    const send = (sql: string) => {
        sent.push(sql);
        return gateway.ExecuteNonQuery(sql);
    };
    const rewrite = async (sql: string, run: () => Promise<any>): Promise<any> => {
        const outer = outerTransaction.getStore();
        if (outer === undefined) {
            return run();
        }
        if (BEGIN.test(sql)) {
            if (outer.savepoint !== null) {
                throw new Error('cannot start a transaction within a transaction');
            }
            // Taken before the await, so a concurrent BEGIN sees it.
            const name = `upstream_${nextSavepoint++}`;
            outer.savepoint = name;
            try {
                return await send(`SAVEPOINT ${name}`);
            } catch (err) {
                outer.savepoint = null;
                throw err;
            }
        }
        if (COMMIT.test(sql)) {
            const name = outer.savepoint;
            if (name === null) {
                throw new Error('cannot commit - no transaction is active');
            }
            const result = await send(`RELEASE ${name}`);
            outer.savepoint = null;
            return result;
        }
        if (ROLLBACK.test(sql)) {
            const name = outer.savepoint;
            // An error ended the outer transaction: let upstream rethrow it.
            if (reportOriginalError && !gateway.inTransaction) {
                outer.savepoint = null;
                return 0;
            }
            if (name === null) {
                throw new Error('cannot rollback - no transaction is active');
            }
            await send(`ROLLBACK TO ${name}`);
            const result = await send(`RELEASE ${name}`);
            outer.savepoint = null;
            return result;
        }
        return run();
    };
    return {
        Execute: (sql, args) => rewrite(sql, () => gateway.Execute(sql, args as any)),
        ExecuteJson: (sql, args) => rewrite(sql, () => gateway.ExecuteJson(sql, args as any)),
        ExecuteNonQuery: (sql, args) => rewrite(sql, () => gateway.ExecuteNonQuery(sql, args as any)),
        ExecuteInsert: (sql, args) => rewrite(sql, () => gateway.ExecuteInsert(sql, args as any))
    };
}

let dir: string;
let databasePath: string;
let handle: DatabaseHandle;
let gateway: Gateway;
let prefix: string;

/**
 * Runs `fn` as one call that owns an outer `BEGIN IMMEDIATE`: committed when
 * `fn` resolves, rolled back when it throws. The caller always gets `fn`'s
 * own error.
 */
function inOuterTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return runAsSeparateCaller(() =>
        outerTransaction.run({ savepoint: null }, async () => {
            await gateway.ExecuteNonQuery('BEGIN IMMEDIATE');
            let result: T;
            try {
                result = await fn();
                await gateway.ExecuteNonQuery('COMMIT');
            } catch (err) {
                if (gateway.inTransaction) {
                    await gateway.ExecuteNonQuery('ROLLBACK');
                }
                throw err;
            }
            return result;
        })
    );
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
    gateway = handle.sql as Gateway;
    await migrate(handle, { userId: USER_ID });
    prefix = handle.dbVars.userPrefix;
    await gateway.exec('CREATE TABLE outer_marker (v TEXT NOT NULL)');
    // Committed before each test, outside any outer transaction.
    await handle.database.replaceActivitySessionsV2(USER_ID, [session(100), session(200)]);
    await handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_old']]]));
    globalThis.SQLite = savepointSQLite(gateway);
});

afterEach(async () => {
    await handle?.close().catch(() => {});
    handle = undefined;
    rmSync(dir, { recursive: true, force: true });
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
            await handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new']]]));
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
            await handle.database.saveMutualGraphSnapshot(new Map());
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
                await handle.database.saveMutualGraphSnapshot(new Map());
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
    it('undoes only replaceActivitySessionsV2, and the outer transaction keeps what came before', async () => {
        await inOuterTransaction(async () => {
            await mark('before');
            // start_at is NOT NULL: the insert fails after the method's DELETE ran.
            await expect(
                handle.database.replaceActivitySessionsV2(USER_ID, [session(300), { ...session(0), start: null }])
            ).rejects.toThrow(/NOT NULL constraint failed/);
            expect(gateway.inTransaction).toBe(true);
            await mark('after');
        });
        expect(await markers()).toEqual(['before', 'after']);
        expect(await sessions()).toEqual([
            [100, 110],
            [200, 210]
        ]);
    });

    it('undoes only appendActivitySessionsV2', async () => {
        await inOuterTransaction(async () => {
            await mark('before');
            await expect(
                handle.database.appendActivitySessionsV2({
                    userId: USER_ID,
                    sessions: [{ ...session(0), start: null }],
                    replaceFromStartAt: 150
                })
            ).rejects.toThrow(/NOT NULL constraint failed/);
        });
        expect(await markers()).toEqual(['before']);
        expect(await sessions()).toEqual([
            [100, 110],
            [200, 210]
        ]);
    });

    it('undoes only saveMutualGraphSnapshot', async () => {
        // Its SQL quotes every value, so a NOT NULL cannot be forced; a trigger refuses one row instead.
        await gateway.exec(
            `CREATE TRIGGER refuse_link BEFORE INSERT ON ${prefix}_mutual_graph_links ` +
                `WHEN NEW.mutual_id = 'usr_refused' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
        );
        await inOuterTransaction(async () => {
            await mark('before');
            await expect(
                handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new', 'usr_refused']]]))
            ).rejects.toThrow(/refused by the test/);
            expect(gateway.inTransaction).toBe(true);
        });
        expect(await markers()).toEqual(['before']);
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

        // Without the rule, upstream's ROLLBACK replaces the cause with the savepoint's error.
        globalThis.SQLite = savepointSQLite(gateway, { reportOriginalError: false });
        await expect(
            inOuterTransaction(() =>
                handle.database.appendActivitySessionsV2({ userId: USER_ID, sessions: [session(666)] })
            )
        ).rejects.toThrow(/no such savepoint/);
    });
});

describe('the rewrite', () => {
    it('sends SAVEPOINT and RELEASE for a commit, and ROLLBACK TO then RELEASE for a rollback', async () => {
        const sent: string[] = [];
        globalThis.SQLite = savepointSQLite(gateway, { sent });
        await inOuterTransaction(async () => {
            await handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]);
            const [committed] = sent[0].match(/upstream_\d+/);
            expect(sent).toEqual([`SAVEPOINT ${committed}`, `RELEASE ${committed}`]);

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
        });
        expect(await sessions()).toEqual([[300, 310]]);
    });

    it("refuses a concurrent method's BEGIN while another's savepoint is open, and loses no work", async () => {
        await gateway.exec(
            `CREATE TRIGGER refuse_link BEFORE INSERT ON ${prefix}_mutual_graph_links ` +
                `WHEN NEW.mutual_id = 'usr_refused' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
        );
        const [replaced, saved] = await inOuterTransaction(() =>
            Promise.allSettled([
                handle.database.replaceActivitySessionsV2(USER_ID, [session(300)]),
                handle.database.saveMutualGraphSnapshot(new Map([[FRIEND, ['usr_new', 'usr_refused']]]))
            ])
        );
        expect(replaced.status).toBe('fulfilled');
        expect(saved).toMatchObject({
            status: 'rejected',
            reason: { message: 'cannot start a transaction within a transaction' }
        });
        expect(await sessions()).toEqual([[300, 310]]);
        expect(await mutualLinks()).toEqual([[FRIEND, 'usr_old']]);
    });

    it('fails a COMMIT with no savepoint open, and leaves the outer transaction open', async () => {
        const abandoned = new Error('the outer transaction is abandoned');
        await expect(
            inOuterTransaction(async () => {
                await mark('before');
                await expect(globalThis.SQLite.ExecuteNonQuery('COMMIT')).rejects.toThrow(
                    /^cannot commit - no transaction is active$/
                );
                expect(gateway.inTransaction).toBe(true);
                throw abandoned;
            })
        ).rejects.toBe(abandoned);
        // The stray COMMIT committed nothing.
        expect(await markers()).toEqual([]);
    });

    it('fails a ROLLBACK with no savepoint open, and leaves the outer transaction open', async () => {
        await inOuterTransaction(async () => {
            await mark('before');
            await expect(globalThis.SQLite.ExecuteNonQuery('ROLLBACK')).rejects.toThrow(
                /^cannot rollback - no transaction is active$/
            );
            expect(gateway.inTransaction).toBe(true);
        });
        expect(await markers()).toEqual(['before']);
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
