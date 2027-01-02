/**
 * A client's user write over RPC runs in one transaction of its own: its
 * statements are stored together or not at all. Methods that must not run in
 * one (`vacuum`, the `feed-dedup` writers) never do.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import type { Gateway } from '../../src/db/gateway.ts';
import { callScope } from '../../src/db/scopes.ts';
import { FEED_DEDUP_METHODS } from '../../src/feed-dedup.ts';
import { dbManifestEntry } from '../../../shared/protocol/db-manifest.ts';
import { encodeRpcValue } from '../../../shared/protocol/codec.ts';
import { dispatchRpc } from '../../src/rpc.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const FRIEND = 'usr_aaaaaaaa-0000-0000-0000-000000000001';

let dir: string;
let handle: DatabaseHandle;
let gateway: Gateway;
const replaced: [string, Function][] = [];

const rpc = (method: string, args: unknown[] = []) =>
    dispatchRpc(
        handle,
        { target: 'db', method, args: encodeRpcValue(args) },
        { getCurrentUser: () => ({ id: USER_ID }) }
    );

/** Stands in for a facade method until the test ends. */
function replaceMethod(name: string, fn: Function) {
    replaced.push([name, handle.database[name]]);
    handle.database[name] = fn;
}

const probeRows = async () => (await gateway.Execute('SELECT v FROM probe ORDER BY rowid')).map((row) => row[0]);

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-user-write-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true, connection: 'worker' });
    gateway = handle.sql as Gateway;
    await migrate(handle, { userId: USER_ID });
    await gateway.exec('CREATE TABLE probe (v TEXT NOT NULL)');
    await gateway.exec(
        "CREATE TRIGGER end_transaction BEFORE INSERT ON probe WHEN NEW.v = 'end' " +
            "BEGIN SELECT RAISE(ROLLBACK, 'the transaction ended under the write'); END"
    );
});

afterEach(async () => {
    for (const [name, original] of replaced.splice(0).toReversed()) {
        handle.database[name] = original;
    }
    vi.restoreAllMocks();
    await gateway.exec('DELETE FROM probe');
});

afterAll(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('a wrapped user write', () => {
    it('leaves no row from its first statement when its second fails', async () => {
        replaceMethod('setUserMemo', async () => {
            await globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('first')");
            // Not awaited, as many upstream methods do.
            void globalThis.SQLite.ExecuteNonQuery('INSERT INTO no_such_table (v) VALUES (1)').catch(() => {});
        });
        expect(await rpc('setUserMemo', [])).toEqual({ ok: false, error: 'no such table: no_such_table' });
        expect(gateway.inTransaction).toBe(false);
        expect(await probeRows()).toEqual([]);
    });

    it('commits when every statement succeeds', async () => {
        replaceMethod('setUserMemo', async () => {
            await globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('first')");
            await globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('second')");
            return gateway.inTransaction;
        });
        expect(await rpc('setUserMemo', [])).toEqual({ ok: true, result: true });
        expect(await probeRows()).toEqual(['first', 'second']);
    });

    it('does not store a statement already posted when an error ended the transaction', async () => {
        replaceMethod('setUserMemo', async () => {
            // Both posted in the same turn: the second reaches the worker after the first ended the transaction.
            const ended = globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('end')");
            const after = globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('after')");
            await Promise.allSettled([ended, after]);
            await expect(after).rejects.toThrow(/^the transaction ended under the write$/);
            await expect(globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('later')")).rejects.toThrow(
                /^the transaction ended under the write$/
            );
        });
        expect(await rpc('setUserMemo', [])).toEqual({ ok: false, error: 'the transaction ended under the write' });
        expect(await probeRows()).toEqual([]);
    });

    it('commits saveMutualGraphSnapshot and replaceActivitySessionsV2 with the outer transaction', async () => {
        const spy = vi.spyOn(gateway, 'runInTransaction');
        const sessions = [{ start: 300, end: 310, isOpenTail: false, sourceRevision: 'r' }];
        expect(await rpc('replaceActivitySessionsV2', [USER_ID, sessions])).toEqual({ ok: true, result: null });
        expect(await rpc('saveMutualGraphSnapshot', [new Map([[FRIEND, ['usr_mutual']]]), [FRIEND]])).toEqual({
            ok: true,
            result: null
        });
        expect(spy).toHaveBeenCalledTimes(2);
        const prefix = handle.dbVars.userPrefix;
        expect(await gateway.Execute(`SELECT start_at, end_at FROM ${prefix}_activity_sessions_v2`)).toEqual([
            [300, 310]
        ]);
        expect(await gateway.Execute(`SELECT friend_id, mutual_id FROM ${prefix}_mutual_graph_links`)).toEqual([
            [FRIEND, 'usr_mutual']
        ]);
    });

    it('runs initUserTables for the signed-in user in a transaction, and its backfills after the commit', async () => {
        let committedAt = 0;
        let order = 0;
        const runInTransaction = gateway.runInTransaction.bind(gateway);
        vi.spyOn(gateway, 'runInTransaction').mockImplementation(async (scope, fn) => {
            try {
                return await runInTransaction(scope, fn);
            } finally {
                committedAt = ++order;
            }
        });
        const target = globalThis.SQLite;
        const backfillSettledAt: number[] = [];
        globalThis.SQLite = new Proxy(target, {
            get(object, key) {
                const value = object[key];
                if (typeof value !== 'function') {
                    return value;
                }
                return (sql: string, args?: unknown) => {
                    const outcome = value.call(object, sql, args);
                    // The backfills are callers of their own, in the background lane.
                    if (callScope.getStore()?.lane === 'background' && /seen_avatars|entity_cache/i.test(sql)) {
                        void outcome.finally(() => backfillSettledAt.push(++order)).catch(() => {});
                    }
                    return outcome;
                };
            }
        });
        try {
            expect(await rpc('initUserTables', [USER_ID])).toEqual({ ok: true, result: null });
            expect(committedAt).toBeGreaterThan(0);
            await vi.waitFor(() => expect(backfillSettledAt.length).toBeGreaterThan(0));
            for (const at of backfillSettledAt) {
                expect(at).toBeGreaterThan(committedAt);
            }
        } finally {
            globalThis.SQLite = target;
        }
    });
});

describe('never wrapped', () => {
    const probe = async () => {
        await globalThis.SQLite.Execute('SELECT 1');
        return gateway.inTransaction;
    };

    // The feed writers are `event` methods, which a client may not call at all.
    const clientCallable = FEED_DEDUP_METHODS.filter((method) => dbManifestEntry(method)?.class !== 'event');

    it.each(clientCallable)('%s, a feed-dedup method', async (method) => {
        replaceMethod(method, probe);
        // A friend-log entry needs a type a client may write.
        expect(await rpc(method, [{ type: 'FriendRequest' }])).toEqual({ ok: true, result: false });
    });

    it('vacuum', async () => {
        replaceMethod('vacuum', probe);
        expect(await rpc('vacuum', [])).toEqual({ ok: true, result: false });
    });

    it('unlike a wrapped write, whose probe sees its transaction', async () => {
        replaceMethod('setUserMemo', probe);
        expect(await rpc('setUserMemo', [])).toEqual({ ok: true, result: true });
    });
});
