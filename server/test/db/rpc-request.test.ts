/**
 * The request record's table: created alongside the app's tables, written in
 * each of its states, and pruned after a day.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { SQLiteContract } from '../../src/db/database.ts';
import {
    createRpcRequestTable,
    lookup,
    prune,
    RECORD_LIFETIME_MS,
    RECORD_TRUSTED_FOR_MS,
    recordDone,
    recordFailed,
    recordInTransaction,
    recordPending,
    recordRefused,
    type StoredReply
} from '../../src/db/rpc-request.ts';
import { memoryDb } from '../helpers/memory-sqlite.ts';

/** `window.SQLite` over the shared in-memory database. */
const sql: SQLiteContract = {
    Execute(text, args) {
        const statement = memoryDb.prepare(text);
        statement.setReturnArrays(true);
        return statement.all((args ?? {}) as any) as unknown as any[][];
    },
    ExecuteJson: () => {
        throw new Error('unused');
    },
    ExecuteNonQuery(text, args) {
        return Number(memoryDb.prepare(text).run((args ?? {}) as any).changes);
    },
    ExecuteInsert: () => {
        throw new Error('unused');
    }
};

const ID = '7d5bb0a2-2f4b-4c8e-9a43-0c6f1a2b3c4d';
const OK: StoredReply = { status: 200, ok: true, reply: '{"ok":true,"result":1}', noBody: null };

beforeEach(async () => {
    await createRpcRequestTable(sql);
    memoryDb.exec('DELETE FROM rpc_request');
});

describe('rpc_request', () => {
    it('is created once, and again without error', async () => {
        await createRpcRequestTable(sql);
        const columns = memoryDb
            .prepare('SELECT name FROM pragma_table_info(?)')
            .all('rpc_request')
            .map((row) => row.name);
        expect(columns).toEqual(['id', 'digest', 'state', 'status', 'ok', 'reply', 'no_body', 'created_at']);
    });

    it('fails to record a write in its transaction under an id that already has a row', async () => {
        await recordRefused(sql, ID, 1000);
        await expect(recordInTransaction(sql, ID, 'digest-a', OK, 2000)).rejects.toThrow(/UNIQUE/);
        expect(await lookup(sql, ID)).toMatchObject({ state: 'refused' });
    });

    it('records a failed request in one step, and keeps the first record of an id', async () => {
        await recordInTransaction(sql, ID, 'digest-a', OK, 1000);
        await recordFailed(sql, ID, 'digest-b', { ...OK, ok: false }, 2000);
        expect(await lookup(sql, ID)).toEqual({
            id: ID,
            digest: 'digest-a',
            state: 'done',
            status: 200,
            ok: true,
            reply: '{"ok":true,"result":1}',
            noBody: null,
            createdAt: 1000
        });
    });

    it('records pending, then done with the reply', async () => {
        await recordPending(sql, ID, 'digest-a', 1000);
        expect(await lookup(sql, ID)).toMatchObject({ state: 'pending', ok: null, status: null, reply: null });
        await recordDone(sql, ID, { status: 201, ok: true, reply: null, noBody: 'large' });
        expect(await lookup(sql, ID)).toMatchObject({ state: 'done', status: 201, ok: true, noBody: 'large' });
    });

    it('refuses a second pending record of one id', async () => {
        await recordPending(sql, ID, 'digest-a', 1000);
        await expect(recordPending(sql, ID, 'digest-a', 1000)).rejects.toThrow(/UNIQUE/);
    });

    it('records a refused id with no digest, but never over an existing row', async () => {
        await recordRefused(sql, ID, 1000);
        expect(await lookup(sql, ID)).toMatchObject({ state: 'refused', digest: null });
        const other = '8d5bb0a2-2f4b-4c8e-9a43-0c6f1a2b3c4d';
        await recordInTransaction(sql, other, 'digest-a', OK, 1000);
        await recordRefused(sql, other, 2000);
        expect(await lookup(sql, other)).toMatchObject({ state: 'done' });
    });

    it('finds nothing for an unknown id', async () => {
        expect(await lookup(sql, ID)).toBeNull();
    });

    it('prunes rows at 24 hours, not before', async () => {
        await recordInTransaction(sql, ID, 'digest-a', OK, 0);
        expect(await prune(sql, RECORD_LIFETIME_MS - 1)).toBe(0);
        expect(await lookup(sql, ID)).not.toBeNull();
        expect(await prune(sql, RECORD_LIFETIME_MS)).toBe(1);
        expect(await lookup(sql, ID)).toBeNull();
    });

    it('trusts a missing row for an hour less than rows are kept', () => {
        expect(RECORD_LIFETIME_MS).toBe(24 * 60 * 60 * 1000);
        expect(RECORD_TRUSTED_FOR_MS).toBe(23 * 60 * 60 * 1000);
    });
});
