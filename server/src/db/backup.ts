/**
 * Rotating, gzip-compressed "safety backup" of `VRCX.sqlite3`, taken once at
 * `serve` startup before the app opens the database.
 *
 * Why it exists: `serve` mounts the headless app, and mounting it runs the
 * migration layer (`src/stores/vrcx.js`'s `updateDatabaseVersion`). A bad
 * migration, or any other change that writes before anyone notices, is the
 * one class of bug that damages data rather than just breaking a screen. A
 * copy from the previous startup turns that from "lost history" into "lose
 * what happened since the last restart".
 *
 * Why a SQLite snapshot rather than a plain file copy: the database runs in
 * WAL mode (`server/src/db/connection.ts`), so `.sqlite3` on its own can be
 * missing everything written since the last checkpoint - exactly the recent
 * data a safety copy is most valuable for. `VACUUM INTO` reads through the
 * WAL and writes one consistent, already-compacted file, without an app-level
 * connection ever existing. It is only a *read* of the source. If SQLite
 * cannot open or read the source at all (a corrupt database, or one another
 * process is mid-write), the snapshot fails and this falls back to a raw file
 * copy - including the `-wal` sidecar - which is still better as forensic
 * evidence than no backup. `serve` takes the database write lock before
 * calling this, so no other `serve`/`pipeline` can be writing to it during
 * the copy.
 *
 * Why gzip: a VRCX database is mostly text, so it compresses to a small
 * fraction of its size, which makes keeping several copies cheap. The
 * snapshot is streamed through `zlib.createGzip()` into a `.part` file and
 * only renamed into place once complete, so a crash or full disk can never
 * leave a truncated file that looks like a restorable backup.
 *
 * Rotation keeps `keep` snapshots (default {@link DEFAULT_BACKUP_COUNT});
 * `keep = 0` disables the feature. They are the newest ones, except that one
 * slot holds an older "anchor" copy (see `rotateBackups`), so a burst of
 * restarts after the data went bad cannot replace every copy from before it.
 * Files are
 * named `VRCX-<ISO timestamp>.sqlite3.gz`, so lexical order is age order and
 * heap/disk details cannot reorder them. Only files matching that exact
 * pattern (and the `-wal.gz` sidecar of the fallback) are ever deleted, so the
 * directory is safe to share.
 */

import {
    closeSync,
    copyFileSync,
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmSync,
    statSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

import { log } from '../log.ts';
import { SQLiteShim } from './connection.ts';

/** Default snapshots to keep, when neither the flag nor the env var is set. */
export const DEFAULT_BACKUP_COUNT = 5;

/**
 * `backups/` next to the database, rather than in the app data directory:
 * `VRCX_DATABASE` may point anywhere (a Docker volume, a mounted disk), and
 * the copies belong with the file they are copies of.
 */
export function backupDirectoryFor(databasePath: string): string {
    return path.join(path.dirname(databasePath), 'backups');
}

/**
 * Matches only the completed snapshots this module writes. Anything else in
 * the directory is left alone.
 */
const BACKUP_MAIN = /^VRCX-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.sqlite3\.gz$/;
/** Raw-copy fallback sidecar for a `-wal` that could not be snapshotted. */
const BACKUP_WAL = /^VRCX-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.sqlite3-wal\.gz$/;
/** Interrupted `VACUUM INTO` target, stashed WAL, or gzip output, cleaned on the next run. */
const BACKUP_INTERMEDIATE = /^VRCX-.*\.(work|work-wal|part)$/;

/**
 * `--db-backups=N` on `serve`, else `VRCX_DB_BACKUPS`, else
 * {@link DEFAULT_BACKUP_COUNT}. An unparseable value warns and uses the
 * default rather than stopping the server: a typo in a backup setting must
 * not cost more uptime than having no backups would.
 */
export function resolveBackupCount({
    flags = {},
    env = process.env
}: { flags?: Record<string, unknown>; env?: Record<string, string | undefined> } = {}): number {
    const flagValue = flags['db-backups'];
    const raw = typeof flagValue === 'string' ? flagValue : env.VRCX_DB_BACKUPS;
    if (raw === undefined || raw === null || raw === '') {
        return DEFAULT_BACKUP_COUNT;
    }
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) {
        log.warn(
            `Ignoring invalid backup count ${JSON.stringify(text)} ` +
                `(VRCX_DB_BACKUPS/--db-backups); using ${DEFAULT_BACKUP_COUNT}.`
        );
        return DEFAULT_BACKUP_COUNT;
    }
    return Number(text);
}

/**
 * Takes one compressed snapshot and rotates older ones out.
 *
 * @returns The snapshot path, or `null` when nothing
 *   was written (backups disabled, or no database yet - a fresh install
 *   creates one on first run, and there is nothing to protect)
 */
export async function backupDatabaseBeforeStartup(
    databasePath: string,
    { keep = DEFAULT_BACKUP_COUNT, now = new Date() }: { keep?: number; now?: Date } = {}
): Promise<string | null> {
    if (!Number.isInteger(keep) || keep <= 0) {
        return null;
    }
    if (!existsSync(databasePath)) {
        return null;
    }

    const directory = backupDirectoryFor(databasePath);
    mkdirSync(directory, { recursive: true });
    removeIntermediates(directory);

    const destination = path.join(directory, backupFileName(now));
    const startedAt = Date.now();

    // Stash the WAL before SQLite touches the database: opening a corrupt
    // database can make SQLite discard a WAL it considers mismatched, which
    // would lose the one sidecar the raw-copy fallback needs.
    const walStash = `${destination}.work-wal`;
    const hasStashedWal = stashWal(databasePath, walStash);

    const snapshotPath = `${destination}.work`;
    const snapshot = writeSqliteSnapshot(databasePath, snapshotPath);
    if (snapshot === 'notEmptied' || (snapshot === 'failed' && mayHoldRequestReplies(databasePath, walStash))) {
        // No backup rather than one holding clients' stored replies, which a restore would answer repeats from.
        rmSync(snapshotPath, { force: true });
        rmSync(walStash, { force: true });
        log.warn(
            `No startup backup of ${databasePath} was written: its request record (rpc_request) could not be ` +
                'left out of the copy.'
        );
        return null;
    }
    if (snapshot === 'written') {
        const snapshotBytes = statSync(snapshotPath).size;
        rmSync(walStash, { force: true });
        try {
            await gzipFile(snapshotPath, destination);
        } finally {
            rmSync(snapshotPath, { force: true });
        }
        log.info(
            `Startup database backup written to ${destination} ` +
                `(${formatBytes(statSync(destination).size)} from ${formatBytes(snapshotBytes)}, ` +
                `${Date.now() - startedAt}ms, keeping ${keep}).`
        );
    } else {
        try {
            await writeRawCompressedCopy(databasePath, destination, walStash, hasStashedWal);
        } finally {
            rmSync(walStash, { force: true });
        }
        log.warn(
            `Wrote a raw gzip copy of ${databasePath} to ${destination}, because a consistent ` +
                'SQLite snapshot was not possible. The copy may be missing recent WAL data.'
        );
    }

    rotateBackups(directory, keep, now);
    return destination;
}

function backupFileName(date: Date): string {
    // `2026-12-04T19:30:00.123Z` -> `VRCX-2026-12-04T19-30-00-123Z.sqlite3.gz`.
    // Colons are not portable in filenames (Windows), and the fixed-width
    // format sorts lexically exactly like it sorts chronologically.
    const stamp = date.toISOString().replaceAll(':', '-').replaceAll('.', '-');
    return `VRCX-${stamp}.sqlite3.gz`;
}

/**
 * Streams a file through gzip into `destination`, via a `.part` file that is
 * renamed only on success.
 */
async function gzipFile(source: string, destination: string): Promise<void> {
    const partial = `${destination}.part`;
    try {
        await pipeline(createReadStream(source), createGzip(), createWriteStream(partial));
        renameSync(partial, destination);
    } catch (err) {
        rmSync(partial, { force: true });
        throw err;
    }
}

/**
 * @returns `written`; `failed` when SQLite could not snapshot the database
 *   (nothing is left at `destination`); `notEmptied` when the snapshot was
 *   written but its request record could not be emptied (it is still there,
 *   for the caller to delete)
 */
function writeSqliteSnapshot(databasePath: string, destination: string): 'written' | 'failed' | 'notEmptied' {
    let sqlite: SQLiteShim | undefined;
    try {
        // Read-write, not read-only: opening read-write lets SQLite recover a
        // WAL left behind by a crashed process. A read-only connection cannot
        // perform that recovery, and in that exact case (a crash) the backup
        // matters most. No app code runs on this connection.
        sqlite = new SQLiteShim();
        sqlite.open(databasePath);
        sqlite.ExecuteNonQuery(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
    } catch (err) {
        log.warn('Could not snapshot the database with SQLite', {
            message: err instanceof Error ? err.message : String(err)
        });
        // `VACUUM INTO` either writes the whole file or fails; a partial file
        // is not something `VACUUM` should leave, but make sure a failed
        // attempt cannot be mistaken for an older, valid backup.
        rmSync(destination, { force: true });
        return 'failed';
    } finally {
        sqlite?.close();
    }
    try {
        emptyRequestRecord(destination);
    } catch (err) {
        log.warn('Could not empty the request record in the startup backup', {
            message: err instanceof Error ? err.message : String(err)
        });
        return 'notEmptied';
    }
    return 'written';
}

/** The table's name as its schema row stores it; found in the raw bytes when SQLite cannot read the file. */
const REQUEST_TABLE_NAME = Buffer.from('rpc_request');

/**
 * Whether a raw copy of the database could carry the request record: it can
 * be emptied only in a SQLite snapshot, so a file or WAL whose bytes name the
 * table at all is treated as holding replies.
 */
function mayHoldRequestReplies(databasePath: string, walStash: string): boolean {
    return [databasePath, walStash].some((file) => existsSync(file) && fileContains(file, REQUEST_TABLE_NAME));
}

function fileContains(file: string, needle: Buffer): boolean {
    const chunk = Buffer.alloc(1024 * 1024 + needle.length);
    const fd = openSync(file, 'r');
    try {
        let carried = 0;
        let position = 0;
        for (;;) {
            const read = readSync(fd, chunk, carried, chunk.length - carried, position);
            if (read === 0) {
                return false;
            }
            position += read;
            const filled = carried + read;
            if (chunk.subarray(0, filled).includes(needle)) {
                return true;
            }
            // Keep the tail, so a name split across two reads is still found.
            carried = Math.min(needle.length - 1, filled);
            chunk.copy(chunk, 0, filled - carried, filled);
        }
    } finally {
        closeSync(fd);
    }
}

/**
 * Empties the request record in a snapshot: a restored backup must not answer
 * a client's repeat with a reply from before the restore, and the replies
 * should not sit in a file kept for days. Overwritten, not just freed.
 */
function emptyRequestRecord(snapshotPath: string): void {
    // A plain connection: the shim would turn the snapshot's journal to WAL.
    const db = new DatabaseSync(snapshotPath);
    try {
        const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'rpc_request'").get();
        if (exists !== undefined) {
            db.exec('PRAGMA secure_delete = ON');
            db.exec('DELETE FROM rpc_request');
        }
    } finally {
        db.close();
    }
}

/**
 * Copies the WAL aside, so the raw-copy fallback still has it even if a
 * failed SQLite open discards the original. SQLite's default auto-checkpoint
 * keeps the WAL around 4 MB, so this is cheap.
 *
 * @returns Whether a WAL was stashed
 */
function stashWal(databasePath: string, stashPath: string): boolean {
    const walPath = `${databasePath}-wal`;
    if (!existsSync(walPath)) {
        return false;
    }
    try {
        copyFileSync(walPath, stashPath);
        return true;
    } catch (err) {
        log.warn('Could not stash the database WAL before backing up', {
            message: err instanceof Error ? err.message : String(err)
        });
        return false;
    }
}

/**
 * Fallback for a database SQLite cannot read. Compresses the main file plus
 * the WAL sidecar when present; `-shm` is scratch state that SQLite rebuilds
 * from the WAL, so it is deliberately not copied.
 */
async function writeRawCompressedCopy(
    databasePath: string,
    destination: string,
    walStash: string,
    hasStashedWal: boolean
): Promise<void> {
    await gzipFile(databasePath, destination);
    if (hasStashedWal) {
        await gzipFile(walStash, destination.replace(/\.sqlite3\.gz$/, '.sqlite3-wal.gz'));
    }
}

/**
 * Removes leftovers from an interrupted run. Safe to do before taking a new
 * snapshot: `serve` holds the write lock, so no backup of ours is in flight.
 */
function removeIntermediates(directory: string) {
    for (const name of readdirSync(directory)) {
        if (BACKUP_INTERMEDIATE.test(name)) {
            rmSync(path.join(directory, name), { force: true });
        }
    }
}

/** How long before the latest start the anchor copy must have been taken. */
export const BACKUP_ANCHOR_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes snapshots beyond `keep`. Rotation happens after the new snapshot is
 * on disk, so a crash mid-rotation can only leave one extra copy, never one
 * fewer.
 *
 * Keeping only the newest `keep` is not enough: a snapshot is taken on every
 * start, so once the data is damaged (a bad migration or write), a container
 * restart loop or an operator restarting while diagnosing replaces every good
 * copy with a damaged one within `keep` starts - seconds, in a crash loop.
 * So with `keep >= 2`, one slot holds an anchor: the newest snapshot taken at
 * least {@link BACKUP_ANCHOR_AGE_MS} before this start, or the oldest snapshot
 * when none is that old yet. The other slots hold the newest snapshots.
 * However fast the restarts come, a copy from at least a day before the
 * latest start (or the oldest copy there is) survives; only a loop that keeps
 * going for more than a day can rotate it out. `keep = 1` has no spare slot
 * and keeps the newest snapshot only.
 *
 * @param now The time of the snapshot just taken
 */
function rotateBackups(directory: string, keep: number, now: Date) {
    const names = readdirSync(directory)
        .filter((name) => BACKUP_MAIN.test(name))
        .toSorted();
    const kept: Set<string> = new Set();
    if (keep >= 2 && names.length > keep) {
        const cutoff = now.getTime() - BACKUP_ANCHOR_AGE_MS;
        const old = names.filter((name) => backupTime(name) <= cutoff);
        kept.add(old.length > 0 ? old[old.length - 1] : names[0]);
    }
    for (let i = names.length - 1; i >= 0 && kept.size < keep; i--) {
        kept.add(names[i]);
    }
    for (const name of names) {
        if (kept.has(name)) {
            continue;
        }
        rmSync(path.join(directory, name), { force: true });
        const wal = path.join(directory, name.replace(/\.sqlite3\.gz$/, '.sqlite3-wal.gz'));
        if (BACKUP_WAL.test(path.basename(wal))) {
            rmSync(wal, { force: true });
        }
    }
}

/**
 * Inverse of {@link backupFileName}.
 *
 * @param name A name matching `BACKUP_MAIN`
 * @returns Epoch milliseconds
 */
function backupTime(name: string): number {
    const match = /^VRCX-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(name);
    if (!match) {
        return Number.NaN;
    }
    const [, date, hours, minutes, seconds, millis] = match;
    return Date.parse(`${date}T${hours}:${minutes}:${seconds}.${millis}Z`);
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
