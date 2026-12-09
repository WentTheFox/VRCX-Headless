import { copyFileSync, existsSync, rmSync } from 'node:fs';

/**
 * Copies a database with its write-ahead log, so rows not yet checkpointed come along. A `-wal` or `-shm` left at the
 * destination by an earlier, interrupted run is removed first: beside a fresh copy SQLite would read it as that
 * copy's log and serve a stale database.
 */
export function copyDatabase(from: string, to: string) {
    for (const suffix of ['-wal', '-shm']) {
        rmSync(to + suffix, { force: true });
    }
    copyFileSync(from, to);
    for (const suffix of ['-wal', '-shm']) {
        if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
    }
}
