/**
 * An RPC reply reports the real outcome of the call: it waits for every
 * statement the call issued, the ones its method did not await included, and
 * a failed one makes it an error. Work the call starts on its own account (a
 * backfill) or that reacts to it later (a watcher) is not part of it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ref, watch } from 'vue';

import { migrate, openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import { callScope, type Scope } from '../../src/db/scopes.ts';
import { dispatchRpc } from '../../src/rpc.ts';
import { recordStatementScopes } from '../helpers/statement-scopes.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

describe.each(['worker', 'direct'] as const)('with a %s connection', (connection) => {
    let dir: string;
    let handle: DatabaseHandle;

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-settled-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true, connection });
        await migrate(handle, { userId: USER_ID });
        await handle.sql.ExecuteNonQuery('CREATE TABLE IF NOT EXISTS probe (v TEXT)');
    });

    afterAll(async () => {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    afterEach(() => {
        delete handle.database.dropsAFailingStatement;
        delete handle.database.dropsAStatement;
        vi.restoreAllMocks();
    });

    const rpc = (target: string, method: string, args: unknown[] = [], options = {}) =>
        dispatchRpc(handle, { target, method, args }, { getCurrentUser: () => ({ id: USER_ID }), ...options });

    // A direct connection runs a statement where it is made, so a failure the method drops never reaches the
    // reply; only `serve` answers RPC, and it uses the worker.
    it.skipIf(connection === 'direct')(
        "replies with the driver's error when a statement the method dropped fails",
        async () => {
            // A real method's name, standing in: the db target runs only what the database manifest lists.
            const original = handle.database.getWorldMemo;
            handle.database.getWorldMemo = function () {
                // Not awaited, as many upstream facade methods do.
                void (async () =>
                    globalThis.SQLite.ExecuteNonQuery('INSERT INTO no_such_table (v) VALUES (1)'))().catch(() => {});
            };
            try {
                expect(await rpc('db', 'getWorldMemo')).toEqual({
                    ok: false,
                    error: 'no such table: no_such_table'
                });
            } finally {
                handle.database.getWorldMemo = original;
            }
        }
    );

    it('replies only once a dropped statement has written its row', async () => {
        await handle.sql.ExecuteNonQuery('DELETE FROM favorite_friend');
        // An upstream method that does not await its write.
        expect(await rpc('db', 'addFriendToLocalFavorites', ['usr_friend', 'Group 1'])).toEqual({
            ok: true,
            result: null
        });
        expect(await handle.sql.Execute('SELECT user_id, group_name FROM favorite_friend')).toEqual([
            ['usr_friend', 'Group 1']
        ]);
    });

    it("answers initUserTables without waiting for the backfills it starts, which are not the call's", async () => {
        const recorder = recordStatementScopes();
        try {
            expect(await rpc('db', 'initUserTables', [USER_ID])).toEqual({ ok: true, result: null });
            const own = recorder.statements.find((statement) => /CREATE TABLE IF NOT EXISTS/i.test(statement.sql));
            expect(own?.scope?.lane).toBe('interactive');
            const rpcScope = own.scope;
            // The backfills run as callers of their own, in the background lane.
            await vi.waitFor(() => {
                const backfill = recorder.statements.filter(
                    (statement) => statement.scope !== rpcScope && /seen_avatars|entity_cache/i.test(statement.sql)
                );
                expect(backfill.length).toBeGreaterThan(0);
                for (const statement of backfill) {
                    expect(statement.scope?.lane).toBe('background');
                }
            });
        } finally {
            recorder.restore();
        }
    });

    it('does not count what a watcher writes after the call has settled', async () => {
        const changed = ref(0);
        let watcherWrite: Promise<unknown> | null = null;
        let watcherScope: Scope | undefined;
        const stop = watch(changed, () => {
            watcherWrite = new Promise((resolve) => setTimeout(resolve, 30)).then(() => {
                watcherScope = callScope.getStore();
                // Fails: had it counted, the reply below would be an error.
                return (async () => globalThis.SQLite.ExecuteNonQuery('INSERT INTO missing_table VALUES (1)'))().catch(
                    () => 'failed'
                );
            });
        });
        const config = handle.configRepository;
        const setString = config.setString;
        vi.spyOn(config, 'setString').mockImplementation(function (key, value) {
            changed.value += 1;
            return setString.call(this, key, value);
        });
        try {
            expect(await rpc('config', 'setString', ['VRCX_settledTest', 'on'])).toEqual({
                ok: true,
                result: { version: expect.any(Number) }
            });
            await vi.waitUntil(() => watcherWrite !== null);
            expect(await watcherWrite).toBe('failed');
            expect(watcherScope?.closed).toBe(true);
        } finally {
            stop();
        }
    });

    it('gives config, webapi and apikeys calls a scope of their own in the interactive lane', async () => {
        const recorder = recordStatementScopes();
        const savedWebApi = globalThis.WebApi;
        globalThis.WebApi = {
            // A side write the request does not wait for.
            async Execute() {
                void (async () => globalThis.SQLite.ExecuteNonQuery("INSERT INTO probe (v) VALUES ('cookie')"))().catch(
                    () => {}
                );
                return { Item1: 200, Item2: '{}' };
            }
        };
        try {
            await rpc('config', 'setString', ['VRCX_scopeTest', 'value']);
            await rpc('webapi', 'Execute', [{ url: 'https://example.invalid/api/1/worlds' }]);
            await rpc('apikeys', 'list', [], { apiEnabled: true });
            // Only these calls' statements: a backfill from an earlier test may still be running.
            const scopes = new Set(
                recorder.statements
                    .filter((statement) => /configs|probe/.test(statement.sql))
                    .map((statement) => statement.scope)
            );
            expect(scopes.has(undefined)).toBe(false);
            expect(scopes.size).toBeGreaterThanOrEqual(3);
            for (const scope of scopes) {
                expect(scope.lane).toBe('interactive');
            }
            await vi.waitFor(async () =>
                expect(await handle.sql.Execute("SELECT v FROM probe WHERE v = 'cookie'")).toEqual([['cookie']])
            );
        } finally {
            recorder.restore();
            globalThis.WebApi = savedWebApi;
        }
    });

    it("answers a webapi call with VRChat's response even when a side write it started fails", async () => {
        const savedWebApi = globalThis.WebApi;
        globalThis.WebApi = {
            async Execute() {
                void (async () =>
                    globalThis.SQLite.ExecuteNonQuery('INSERT INTO no_such_table (v) VALUES (1)'))().catch(() => {});
                return { Item1: 200, Item2: '{}' };
            }
        };
        try {
            expect(await rpc('webapi', 'Execute', [{ url: 'https://example.invalid/api/1/worlds' }])).toEqual({
                ok: true,
                result: { Item1: 200, Item2: '{}' }
            });
        } finally {
            globalThis.WebApi = savedWebApi;
        }
    });
});
