/**
 * `server/src/db/backup.ts` - the rotating, gzip-compressed startup safety
 * copy of `VRCX.sqlite3`. The load-bearing properties are that the snapshot
 * contains data still sitting in the WAL (the database normally runs in WAL
 * mode) and that the copy is compressed while remaining restorable with a
 * plain `gunzip`.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    DEFAULT_BACKUP_COUNT,
    backupDatabaseBeforeStartup,
    backupDirectoryFor,
    resolveBackupCount
} from '../src/db/backup.ts';

let dir: string;
let databasePath: string;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-backup-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/**
 * Creates the source database and keeps its connection open, so the rows are
 * still in the WAL and not checkpointed into the main file.
 */
function createWalDatabase(): DatabaseSync {
    const db = new DatabaseSync(databasePath);
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    db.exec("INSERT INTO t (v) VALUES ('one')");
    db.exec("INSERT INTO t (v) VALUES ('two')");
    return db;
}

/**
 * Restores a `.sqlite3.gz` backup the way the docs tell an operator to (gunzip
 * to a new file) and reads it back with SQLite.
 */
function readColumn(file: string): string[] {
    const restored = path.join(dir, `restored-${path.basename(file, '.gz')}`);
    writeFileSync(restored, gunzipSync(readFileSync(file)));
    const db = new DatabaseSync(restored, { readOnly: true });
    try {
        return db
            .prepare('SELECT v FROM t ORDER BY id')
            .all()
            .map((row) => String(row.v));
    } finally {
        db.close();
    }
}

describe('backupDatabaseBeforeStartup', () => {
    it('snapshots data still in the WAL, as one gzip file, while the source is open', async () => {
        const source = createWalDatabase();
        try {
            const backup = await backupDatabaseBeforeStartup(databasePath, {
                now: new Date('2026-12-04T19:30:00.123Z')
            });

            expect(backup).toBe(
                path.join(backupDirectoryFor(databasePath), 'VRCX-2026-12-04T19-30-00-123Z.sqlite3.gz')
            );
            expect(existsSync(backup)).toBe(true);
            // Real gzip, not just a `.gz` name.
            expect(readFileSync(backup).subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
            expect(readColumn(backup)).toEqual(['one', 'two']);
            // No `.work`/`.part` leftovers.
            expect(readdirSync(backupDirectoryFor(databasePath))).toEqual(['VRCX-2026-12-04T19-30-00-123Z.sqlite3.gz']);
        } finally {
            source.close();
        }
    });

    it('leaves the request record empty in the copy, and the source untouched', async () => {
        const source = createWalDatabase();
        try {
            source.exec('CREATE TABLE rpc_request (id TEXT PRIMARY KEY, reply TEXT)');
            source.exec(`INSERT INTO rpc_request VALUES ('one', 'a stored reply ${'x'.repeat(200)}')`);
            const backup = await backupDatabaseBeforeStartup(databasePath);
            const bytes = gunzipSync(readFileSync(backup));
            // Overwritten, not just unlinked from the table.
            expect(bytes.includes(Buffer.from('a stored reply'))).toBe(false);
            const restored = path.join(dir, 'restored.sqlite3');
            writeFileSync(restored, bytes);
            const db = new DatabaseSync(restored, { readOnly: true });
            try {
                expect(db.prepare('SELECT COUNT(*) AS n FROM rpc_request').get()).toEqual({ n: 0 });
                expect(db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 2 });
            } finally {
                db.close();
            }
            expect(source.prepare('SELECT COUNT(*) AS n FROM rpc_request').get()).toEqual({ n: 1 });
            expect(readdirSync(backupDirectoryFor(databasePath))).toEqual([path.basename(backup)]);
        } finally {
            source.close();
        }
    });

    it('writes no backup when the request record cannot be emptied in the copy', async () => {
        const source = createWalDatabase();
        try {
            source.exec('CREATE TABLE rpc_request (id TEXT PRIMARY KEY, reply TEXT)');
            source.exec("INSERT INTO rpc_request VALUES ('one', 'a stored reply')");
            source.exec("CREATE TRIGGER keep BEFORE DELETE ON rpc_request BEGIN SELECT RAISE(ABORT, 'kept'); END");
            expect(await backupDatabaseBeforeStartup(databasePath)).toBeNull();
            // Neither the snapshot, its work file, nor a raw copy in its place.
            expect(readdirSync(backupDirectoryFor(databasePath))).toEqual([]);
        } finally {
            source.close();
        }
    });

    it('writes no raw copy of an unreadable database whose bytes name the request record', async () => {
        // Straddles the scanner's first read (1 MiB plus the name's length), so a split name must still be found.
        const filler = Buffer.alloc(1024 * 1024 + 6, 'z');
        writeFileSync(databasePath, Buffer.concat([filler, Buffer.from('rpc_request reply')]));
        expect(await backupDatabaseBeforeStartup(databasePath)).toBeNull();
        expect(readdirSync(backupDirectoryFor(databasePath))).toEqual([]);
    });

    it('compresses a text-heavy database to a small fraction of its size', async () => {
        const db = new DatabaseSync(databasePath);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
        db.exec('BEGIN');
        for (let i = 0; i < 5000; i++) {
            insert.run('the quick brown fox jumps over the lazy dog, repeatedly');
        }
        db.exec('COMMIT');
        db.close();

        const backup = await backupDatabaseBeforeStartup(databasePath);
        expect(statSync(backup).size).toBeLessThan(statSync(databasePath).size / 4);
    });

    it('keeps only the newest N snapshots, cleans interrupted runs, and leaves unrelated files alone', async () => {
        const source = createWalDatabase();
        try {
            const times = [
                '2026-12-01T10:00:00.000Z',
                '2026-12-02T10:00:00.000Z',
                '2026-12-03T10:00:00.000Z',
                '2026-12-04T10:00:00.000Z'
            ];
            for (const time of times) {
                await backupDatabaseBeforeStartup(databasePath, { keep: 2, now: new Date(time) });
            }

            const directory = backupDirectoryFor(databasePath);
            writeFileSync(path.join(directory, 'notes.txt'), 'keep me');
            writeFileSync(path.join(directory, 'VRCX-old.sqlite3'), 'not ours');
            writeFileSync(path.join(directory, 'VRCX-interrupted.sqlite3.gz.work'), 'leftover');
            writeFileSync(path.join(directory, 'VRCX-interrupted.sqlite3.gz.part'), 'leftover');
            await backupDatabaseBeforeStartup(databasePath, {
                keep: 2,
                now: new Date('2026-12-05T10:00:00.000Z')
            });

            expect(readdirSync(directory).toSorted()).toEqual([
                'VRCX-2026-12-04T10-00-00-000Z.sqlite3.gz',
                'VRCX-2026-12-05T10-00-00-000Z.sqlite3.gz',
                'VRCX-old.sqlite3',
                'notes.txt'
            ]);
        } finally {
            source.close();
        }
    });

    it('keeps a copy from before the damage through a burst of restarts', async () => {
        const source = createWalDatabase();
        try {
            await backupDatabaseBeforeStartup(databasePath, {
                now: new Date('2026-12-05T10:00:00.000Z')
            });
            source.exec('DELETE FROM t');
            // A crash loop: one start a second, more starts than copies kept.
            for (let i = 1; i <= 8; i++) {
                await backupDatabaseBeforeStartup(databasePath, {
                    now: new Date(Date.parse('2026-12-05T10:00:00.000Z') + i * 1000)
                });
            }

            const directory = backupDirectoryFor(databasePath);
            const names = readdirSync(directory).toSorted();
            expect(names).toHaveLength(DEFAULT_BACKUP_COUNT);
            expect(names[0]).toBe('VRCX-2026-12-05T10-00-00-000Z.sqlite3.gz');
            expect(readColumn(path.join(directory, names[0]))).toEqual(['one', 'two']);
            // The other slots are still the newest copies.
            expect(names.slice(1)).toEqual([
                'VRCX-2026-12-05T10-00-05-000Z.sqlite3.gz',
                'VRCX-2026-12-05T10-00-06-000Z.sqlite3.gz',
                'VRCX-2026-12-05T10-00-07-000Z.sqlite3.gz',
                'VRCX-2026-12-05T10-00-08-000Z.sqlite3.gz'
            ]);
        } finally {
            source.close();
        }
    });

    it('anchors on the newest copy at least a day old, not the oldest', async () => {
        const source = createWalDatabase();
        try {
            for (const time of [
                '2026-12-01T10:00:00.000Z',
                '2026-12-02T10:00:00.000Z',
                '2026-12-03T10:00:00.000Z',
                '2026-12-04T09:00:00.000Z'
            ]) {
                await backupDatabaseBeforeStartup(databasePath, { keep: 3, now: new Date(time) });
            }
            for (let i = 0; i < 5; i++) {
                await backupDatabaseBeforeStartup(databasePath, {
                    keep: 3,
                    now: new Date(Date.parse('2026-12-04T12:00:00.000Z') + i * 1000)
                });
            }

            expect(readdirSync(backupDirectoryFor(databasePath)).toSorted()).toEqual([
                'VRCX-2026-12-03T10-00-00-000Z.sqlite3.gz',
                'VRCX-2026-12-04T12-00-03-000Z.sqlite3.gz',
                'VRCX-2026-12-04T12-00-04-000Z.sqlite3.gz'
            ]);
        } finally {
            source.close();
        }
    });

    it('keeps only the newest copy when keep is 1', async () => {
        const source = createWalDatabase();
        try {
            for (const time of ['2026-12-01T10:00:00.000Z', '2026-12-05T10:00:00.000Z']) {
                await backupDatabaseBeforeStartup(databasePath, { keep: 1, now: new Date(time) });
            }
            expect(readdirSync(backupDirectoryFor(databasePath))).toEqual(['VRCX-2026-12-05T10-00-00-000Z.sqlite3.gz']);
        } finally {
            source.close();
        }
    });

    it('does nothing when backups are disabled', async () => {
        const source = createWalDatabase();
        try {
            expect(await backupDatabaseBeforeStartup(databasePath, { keep: 0 })).toBeNull();
            expect(existsSync(backupDirectoryFor(databasePath))).toBe(false);
        } finally {
            source.close();
        }
    });

    it('does nothing when there is no database yet', async () => {
        expect(await backupDatabaseBeforeStartup(databasePath, { keep: 3 })).toBeNull();
        expect(existsSync(backupDirectoryFor(databasePath))).toBe(false);
    });

    it('falls back to compressed raw files when SQLite cannot read the database', async () => {
        // A corrupt/unreadable database is exactly when a forensic copy is
        // still worth having, so the failure path must still write something -
        // including the WAL, which may hold recoverable rows.
        writeFileSync(databasePath, 'this is not a sqlite database');
        writeFileSync(`${databasePath}-wal`, 'wal bytes');

        const backup = await backupDatabaseBeforeStartup(databasePath, {
            keep: 1,
            now: new Date('2026-12-04T19:30:00.123Z')
        });

        expect(existsSync(backup)).toBe(true);
        expect(gunzipSync(readFileSync(backup)).toString('utf8')).toBe('this is not a sqlite database');
        const wal = backup.replace(/\.sqlite3\.gz$/, '.sqlite3-wal.gz');
        expect(gunzipSync(readFileSync(wal)).toString('utf8')).toBe('wal bytes');

        // Rotation removes the sidecar together with its snapshot.
        await backupDatabaseBeforeStartup(databasePath, {
            keep: 1,
            now: new Date('2026-12-05T19:30:00.123Z')
        });
        expect(existsSync(backup)).toBe(false);
        expect(existsSync(wal)).toBe(false);
        expect(readdirSync(backupDirectoryFor(databasePath))).toEqual(['VRCX-2026-12-05T19-30-00-123Z.sqlite3.gz']);
    });
});

describe('resolveBackupCount', () => {
    it('defaults when neither the flag nor the env var is set', () => {
        expect(resolveBackupCount({ flags: {}, env: {} })).toBe(DEFAULT_BACKUP_COUNT);
    });

    it('reads VRCX_DB_BACKUPS', () => {
        expect(resolveBackupCount({ flags: {}, env: { VRCX_DB_BACKUPS: '3' } })).toBe(3);
        expect(resolveBackupCount({ flags: {}, env: { VRCX_DB_BACKUPS: ' 7 ' } })).toBe(7);
    });

    it('lets --db-backups win over the env var, including 0 to disable', () => {
        expect(resolveBackupCount({ flags: { 'db-backups': '1' }, env: { VRCX_DB_BACKUPS: '9' } })).toBe(1);
        expect(resolveBackupCount({ flags: { 'db-backups': '0' }, env: { VRCX_DB_BACKUPS: '9' } })).toBe(0);
    });

    it('warns and falls back on an unparseable value instead of failing startup', () => {
        expect(resolveBackupCount({ flags: {}, env: { VRCX_DB_BACKUPS: 'lots' } })).toBe(DEFAULT_BACKUP_COUNT);
        expect(resolveBackupCount({ flags: {}, env: { VRCX_DB_BACKUPS: '-1' } })).toBe(DEFAULT_BACKUP_COUNT);
    });
});
