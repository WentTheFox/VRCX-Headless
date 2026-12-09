import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, describe, expect, it } from 'vitest';

import { generateLargeDatabase, hashFile, LARGE_DATABASE_SEED, mulberry32, userPrefixOf } from './large-db.ts';
import { makeScratchDir, repoRoot } from './launcher.ts';

const scratch = makeScratchDir('vrcx-large-db-test-');
afterAll(() => scratch.remove());

const small = (seed: number, name: string) =>
    generateLargeDatabase({ seed, path: path.join(scratch.dir, name), friends: 50, days: 30 });

describe('large-database generator', () => {
    it('gives the same bytes for the same seed, and different bytes for another', async () => {
        const first = await small(7, 'first.sqlite3');
        const again = await small(7, 'again.sqlite3');
        const other = await small(8, 'other.sqlite3');
        expect(hashFile(again.path)).toBe(hashFile(first.path));
        expect(hashFile(other.path)).not.toBe(hashFile(first.path));
    }, 120_000);

    it('fills the friend, feed and game-log tables of a migrated database', async () => {
        const summary = await small(3, 'filled.sqlite3');
        const db = new DatabaseSync(summary.path, { readOnly: true });
        try {
            const count = (table: string) =>
                (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            expect(count(`${summary.userPrefix}_friend_log_current`)).toBe(50);
            for (const [table, rows] of Object.entries(summary.rows)) {
                expect(rows, table).toBeGreaterThan(0);
                expect(count(table), table).toBe(rows);
            }
            // The schema is the migration's, version and all.
            const version = db.prepare("SELECT value FROM configs WHERE key = 'config:vrcx_databaseversion'").get() as
                | { value: string }
                | undefined;
            expect(Number(version?.value)).toBeGreaterThan(0);
            // Rows are in time order, as a real history is.
            const outOfOrder = db
                .prepare(
                    `SELECT COUNT(*) AS n FROM ${summary.userPrefix}_feed_gps a JOIN ${summary.userPrefix}_feed_gps b ON b.id = a.id + 1 WHERE b.created_at < a.created_at`
                )
                .get() as { n: number };
            expect(outOfOrder.n).toBe(0);
        } finally {
            db.close();
        }
    }, 60_000);

    it('refuses to overwrite a file', async () => {
        const summary = await small(4, 'kept.sqlite3');
        await expect(small(4, 'kept.sqlite3')).rejects.toThrow(/Refusing to overwrite/);
        expect(summary.path).toContain('kept.sqlite3');
    }, 60_000);

    it('builds the table prefix as upstream does', () => {
        expect(userPrefixOf('usr_00000000-0000-4000-8000-000000000001')).toBe('usr00000000000040008000000000000001');
        expect(userPrefixOf('0123456789')).toBe('_0123456789');
    });

    it('draws the same sequence from the same seed', () => {
        const a = mulberry32(42);
        const b = mulberry32(42);
        const c = mulberry32(43);
        const first = [a(), a(), a()];
        expect([b(), b(), b()]).toEqual(first);
        expect([c(), c(), c()]).not.toEqual(first);
        expect(first.every((value) => value >= 0 && value < 1)).toBe(true);
    });
});

describe('the workflows', () => {
    it.each(['integration.yaml', 'benchmarks.yaml'])(
        '%s caches the large database under the generator seed',
        (name) => {
            const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf8');
            expect(workflow).toMatch(new RegExp(`^\\s+LARGE_DATABASE_SEED: ${LARGE_DATABASE_SEED}$`, 'm'));
        }
    );
});
