/**
 * The writer's pragmas and the checkpoint timers (`maintenance.ts`): when a
 * checkpoint runs, when it is skipped, and that maintenance statements wait
 * for another caller's transaction like any other statement.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Gateway, ShutdownError } from '../../src/db/gateway.ts';
import { startCheckpoints, type Checkpoints } from '../../src/db/maintenance.ts';
import { runAsSeparateCaller } from '../../src/db/scopes.ts';
import { startWriterWorker } from '../../src/db/writer-client.ts';
import { JOURNAL_SIZE_LIMIT } from '../../src/db/writer.ts';
import { log } from '../../src/log.ts';

let dir: string;
let databasePath: string;
let gateway: Gateway;
let checkpoints: Checkpoints | null = null;

async function open() {
    const writer = await startWriterWorker(databasePath, { fence: new Int32Array(new SharedArrayBuffer(4)) });
    gateway = new Gateway(writer, { monitor: false });
    await gateway.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
}

const insert = (v: string) => gateway.ExecuteNonQuery('INSERT INTO t (v) VALUES (@v)', { '@v': v });

async function settledSoon(promise: Promise<unknown>, ms = 100): Promise<boolean> {
    let settled = false;
    promise.then(
        () => (settled = true),
        () => (settled = true)
    );
    await new Promise((resolve) => setTimeout(resolve, ms));
    return settled;
}

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-maintenance-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
    vi.spyOn(log, 'debug').mockImplementation(() => {});
    await open();
});

afterEach(async () => {
    checkpoints?.stop();
    checkpoints = null;
    await gateway?.close({ deadlineMs: 0, closeDeadlineMs: 500 }).catch(() => {});
    gateway = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

describe('the writer connection', () => {
    it('limits the write-ahead log it leaves behind', async () => {
        expect(await gateway.Execute('PRAGMA journal_size_limit')).toEqual([[JOURNAL_SIZE_LIMIT]]);
    });
});

describe('startCheckpoints', () => {
    it('runs a PASSIVE checkpoint on its interval', async () => {
        const spy = vi.spyOn(gateway, 'checkpoint');
        checkpoints = startCheckpoints(gateway, { passiveMs: 20, truncateMs: 60_000 });
        await vi.waitFor(() => expect(spy).toHaveBeenCalledWith('PASSIVE', {}));
        expect(await checkpoints.passive()).toBe('done');
    });

    it('runs a TRUNCATE checkpoint and restores the usual busy timeout', async () => {
        await insert('a');
        checkpoints = startCheckpoints(gateway, { passiveMs: 60_000, truncateMs: 60_000 });
        expect(await checkpoints.truncate()).toBe('done');
        expect(await gateway.Execute('PRAGMA busy_timeout')).toEqual([[5000]]);
    });

    it('skips TRUNCATE while a transaction is open', async () => {
        checkpoints = startCheckpoints(gateway, { passiveMs: 60_000, truncateMs: 60_000 });
        let commit: () => void;
        const owner = runAsSeparateCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('open');
            await new Promise<void>((resolve) => {
                commit = resolve;
            });
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await vi.waitUntil(() => commit !== undefined);
        expect(await checkpoints.truncate()).toBe('skipped');
        commit();
        await owner;
    });

    it('reports busy, not stuck, when another connection is in its way', async () => {
        await insert('before the reader');
        const reader = new DatabaseSync(databasePath);
        try {
            reader.exec('BEGIN');
            reader.prepare('SELECT COUNT(*) FROM t').get();
            await insert('after the reader');
            checkpoints = startCheckpoints(gateway, {
                passiveMs: 60_000,
                truncateMs: 60_000,
                truncateBusyTimeoutMs: 50
            });
            const started = Date.now();
            expect(await checkpoints.truncate()).toBe('busy');
            expect(Date.now() - started).toBeLessThan(2000);
            expect(await gateway.Execute('PRAGMA busy_timeout')).toEqual([[5000]]);
        } finally {
            reader.exec('ROLLBACK');
            reader.close();
        }
    });

    it('runs a TRUNCATE asked for while a PASSIVE is under way after it, not instead of it', async () => {
        const spy = vi.spyOn(gateway, 'checkpoint');
        checkpoints = startCheckpoints(gateway, { passiveMs: 60_000, truncateMs: 60_000 });
        let commit: () => void;
        const owner = runAsSeparateCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('holds the passive back');
            await new Promise<void>((resolve) => {
                commit = resolve;
            });
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await vi.waitUntil(() => commit !== undefined);
        const passive = checkpoints.passive();
        const truncate = checkpoints.truncate();
        commit();
        await owner;
        expect(await passive).toBe('done');
        expect(await truncate).toBe('done');
        expect(spy.mock.calls.map(([mode]) => mode)).toEqual(['PASSIVE', 'TRUNCATE']);
    });

    it('stops once the gateway stops accepting statements', async () => {
        checkpoints = startCheckpoints(gateway, { passiveMs: 60_000, truncateMs: 60_000 });
        gateway.stopAccepting();
        expect(await checkpoints.passive()).toBe('stopped');
        expect(await checkpoints.truncate()).toBe('stopped');
    });
});

describe('maintenance statements', () => {
    it("wait for another caller's open transaction, then run", async () => {
        let commit: () => void;
        const owner = runAsSeparateCaller(async () => {
            await gateway.ExecuteNonQuery('BEGIN');
            await insert('in the transaction');
            await new Promise<void>((resolve) => {
                commit = resolve;
            });
            await gateway.ExecuteNonQuery('COMMIT');
        });
        await vi.waitUntil(() => commit !== undefined);
        const vacuum = runAsSeparateCaller(() => gateway.ExecuteNonQuery('VACUUM'));
        expect(await settledSoon(vacuum)).toBe(false);
        commit();
        await owner;
        await expect(vacuum).resolves.toBeTypeOf('number');
    });

    it('are refused once the gateway stops accepting', async () => {
        gateway.stopAccepting();
        await expect(gateway.ExecuteNonQuery('VACUUM')).rejects.toBeInstanceOf(ShutdownError);
        await expect(gateway.checkpoint('PASSIVE')).rejects.toBeInstanceOf(ShutdownError);
    });
});
