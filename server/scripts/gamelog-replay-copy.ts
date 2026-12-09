import { copyFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';

const resolve = (file: string) => (existsSync(file) ? realpathSync(file) : path.resolve(file));

/**
 * Copies a database with its write-ahead log, so rows not yet checkpointed come along. A `-wal` or `-shm` left at the
 * destination by an earlier, interrupted run is removed first: beside a fresh copy SQLite would read it as that
 * copy's log and serve a stale database.
 */
export function copyDatabase(from: string, to: string) {
    // Before anything is deleted: with one file on both sides the source's own log would go.
    if (resolve(from) === resolve(to)) {
        throw new Error(`Refusing to copy ${from} onto itself`);
    }
    for (const suffix of ['-wal', '-shm']) {
        rmSync(to + suffix, { force: true });
    }
    copyFileSync(from, to);
    for (const suffix of ['-wal', '-shm']) {
        if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
    }
}
