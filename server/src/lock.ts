/**
 * A single-writer lock for `VRCX.sqlite3`, held by whichever long-running
 * process (`serve`, `pipeline`) currently owns the VRChat pipeline
 * connection. SQLite/WAL itself gives no exclusivity signal to build this
 * on — `server/src/db/connection.ts` deliberately uses `locking_mode=NORMAL`
 * (ported from `Dotnet/SQLite.cs`'s own connection string) so short-lived
 * commands (`query`, `tables`, `info`) can coexist with a running `serve`;
 * `node:sqlite` has no `SQLITE_OPEN_EXCLUSIVE` equivalent either. So this is
 * a hand-rolled PID lockfile next to the database instead, using
 * `fs.openSync(path, 'wx')` — an atomic exclusive-create with no new
 * dependency (throws `EEXIST` if another lock is already there).
 *
 * This only protects against *this fork's own* processes stepping on each
 * other (two `serve`s, or `serve` + `pipeline`, against the same file) —
 * it can't stop an old, unmodified upstream desktop build from opening the
 * same `VRCX.sqlite3` directly, since that build has no idea this lockfile
 * convention exists. That gap is exactly what CLAUDE.md's own "back up
 * VRCX.sqlite3, don't run both at once" warning already covers by
 * documentation; this closes the half of the risk this fork's own code can
 * actually enforce.
 *
 * Staleness used to be checked by pid liveness alone (`kill(pid, 0)`), which
 * is unsound the moment a container is involved: if `serve` is SIGKILLed,
 * OOM-killed, or the host loses power instead of exiting cleanly (so
 * `installLockReleaseOnExit`'s handler never runs), the lockfile survives on
 * the bind-mounted data volume with the old container's pid in it — and a
 * fresh container gets its own, separately-numbered-from-zero pid namespace
 * where pid 1 (or whatever pid got reused) is *always* alive, being that
 * container's own main process. `kill(pid, 0)` has no way to tell "the
 * numerically same pid, but a completely different process" from "still the
 * same process" across that boundary, so the lock looked permanently held —
 * found via a real homelab deployment hitting exactly this after a restart.
 * Fixed by additionally recording each pid's `/proc/<pid>/stat` start-time
 * field (`readProcStartTime`) when the lock is written, and requiring it to
 * still match, when available, before trusting a `kill`-alive pid as the
 * lock's real owner — start time is stable for a process's whole lifetime
 * and, unlike a container's own uptime, measured against the shared host
 * kernel's boot clock, so it stays meaningful across a container restart.
 *
 * That check still assumes the reader and the holder share a PID namespace.
 * Two *live* containers on one data volume don't: each sees the other's pid
 * as missing (or as its own pid 1), so a second `serve` judged the first's
 * lock stale, deleted it and started, and one-off `docker run --rm ...
 * migrate` commands ran against a live server. So each lock now records:
 *
 * - `ns`, the writer's PID-namespace identity (hostname plus the `/proc/self/ns/pid` link on Linux, hostname alone
 *   elsewhere). A reader only probes the pid when `ns` matches its own.
 * - A heartbeat: the holder touches the lock file's mtime every `HEARTBEAT_MS`. A lock from another namespace is held
 *   while its mtime is younger than `STALE_AFTER_MS`, and taken over after that. Without procfs (Windows, macOS) the
 *   heartbeat also settles a reused pid: an alive pid with a stale heartbeat is not the process that wrote the lock.
 *   The heartbeat runs on a worker thread (`lock-heartbeat-worker.ts`), so it says "this process is alive", not "this
 *   process's event loop is free": synchronous work on the main thread can last longer than `STALE_AFTER_MS`.
 * - `token`, a random id, so a process only ever deletes or touches the lock it wrote itself.
 *
 * Taking over a stale lock happens under a short-lived `<lock>.takeover`
 * file (exclusive create), with the staleness re-checked inside it, so two
 * processes that find the same stale lock can't both delete and create.
 *
 * A holder that finds its lock taken over anyway (the whole process was
 * paused for over `STALE_AFTER_MS`: a suspended VM, a stopped container)
 * tells its owner through `acquireLock`'s `onLost`, and `serve`/`pipeline`
 * shut down: two processes must not keep writing one database.
 */
import { randomUUID } from 'node:crypto';
import {
    closeSync,
    existsSync,
    openSync,
    readFileSync,
    readlinkSync,
    statSync,
    unlinkSync,
    utimesSync,
    writeSync
} from 'node:fs';
import { hostname } from 'node:os';
import { Worker } from 'node:worker_threads';

import { log } from './log.ts';

/** How often the holder refreshes the lock file's mtime. */
export const HEARTBEAT_MS = 10_000;
/** A lock whose mtime is older than this is no longer being refreshed. */
export const STALE_AFTER_MS = 60_000;
/** A `.takeover` file older than this was left by a crashed takeover. */
const TAKEOVER_STALE_MS = 10_000;
/** An unparsable lock younger than this is a lock still being written. */
const BEING_WRITTEN_MS = 5_000;

function lockPathFor(databasePath: string): string {
    return `${databasePath}.lock`;
}

let procAvailable: boolean | undefined;

const noop = () => {};

/**
 * @returns Whether `/proc/<pid>/stat` is readable at all on this
 *   platform — checked once via `/proc/self`, which always resolves for
 *   _this_ process if procfs exists at all, regardless of which pid a
 *   later call asks about
 */
function isProcAvailable(): boolean {
    if (procAvailable === undefined) {
        procAvailable = existsSync('/proc/self/stat');
    }
    return procAvailable;
}

let namespaceId: string | undefined;

/**
 * This process's PID-namespace identity: pids recorded under the same value
 * can be probed with `kill`/`/proc`, pids under any other value can't. The
 * hostname alone isn't enough on Linux (a compose `hostname:` can repeat
 * it), and the namespace link alone isn't either (every host's initial
 * namespace has the same inode), so Linux uses both.
 */
export function currentNamespaceId(): string {
    if (namespaceId === undefined) {
        let ns = '';
        if (isProcAvailable()) {
            try {
                ns = readlinkSync('/proc/self/ns/pid');
            } catch {
                // No namespace link (old kernel, restricted /proc).
            }
        }
        namespaceId = ns ? `${hostname()}/${ns}` : hostname();
    }
    return namespaceId;
}

/**
 * A process's start-time field from `/proc/<pid>/stat` (field 22 — see
 * `man proc`), used as a PID-reuse-proof identity check: unlike the pid
 * itself, this is stable for a given process's whole lifetime and — because
 * it's measured against the *host* kernel's boot clock, not any container's
 * own uptime — stays meaningful across a container restart even though
 * containers get a fresh, reused-from-zero PID namespace each time.
 * `comm` (field 2) is parenthesized and may itself contain spaces/parens,
 * so fields are read from the *last* `)` rather than by splitting on the
 * first space.
 *
 * @returns The start-time field; `null` if
 *   `/proc` says no such process exists right now; `undefined` if that
 *   can't be determined (no procfs on this platform, or some other read
 *   error) — callers should fall back to a plain `kill(pid, 0)` probe
 */
function readProcStartTime(pid: number): string | null | undefined {
    if (!isProcAvailable()) {
        return undefined;
    }
    let stat;
    try {
        stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (err) {
        return err.code === 'ENOENT' ? null : undefined;
    }
    try {
        const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
        const fields = afterComm.trim().split(' ');
        return fields[19] ?? undefined;
    } catch {
        return undefined;
    }
}

export type LockRecord = {
    pid: number;
    startedAt: string;
    procStart?: string | null;
    ns?: string;
    token?: string;
    heartbeat?: boolean;
};

/**
 * @returns `null` if
 *   the file is missing; `record: null` if it exists but isn't a lock record
 *   (unreadable, not JSON, or empty because its writer is between the
 *   exclusive create and the write)
 */
function readLockFile(lockPath: string): { record: LockRecord | null; mtimeMs: number } | null {
    let mtimeMs;
    try {
        ({ mtimeMs } = statSync(lockPath));
    } catch {
        return null;
    }
    try {
        const record = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (typeof record.pid === 'number') {
            return { record, mtimeMs };
        }
    } catch (err) {
        if (err.code === 'ENOENT') {
            return null;
        }
    }
    return { record: null, mtimeMs };
}

/**
 * @returns Whether `kill(pid, 0)` finds a process
 */
function pidExists(pid: number): boolean {
    try {
        // Signal 0 sends nothing; it only probes whether the process
        // exists and is signalable. ESRCH = gone, EPERM = alive but owned
        // by someone else (still alive from our point of view — we can't
        // safely treat it as stale).
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code !== 'ESRCH';
    }
}

/**
 * Whether the process that wrote a lock still holds it.
 *
 * - Another PID namespace: its pid means nothing here, so only the heartbeat counts.
 * - This namespace with procfs: pid plus start time, as before.
 * - This namespace without procfs: the pid must exist and, for a lock that keeps a heartbeat, the heartbeat must be
 *   fresh, or the pid was reused.
 *
 * A lock written before these fields existed has no `ns` and no
 * `heartbeat`, and is judged by the pid checks alone, as it used to be.
 *
 * A file that isn't a lock record counts as held for `BEING_WRITTEN_MS`
 * after its mtime: it is most likely a lock whose writer hasn't written it
 * yet, and deleting that would let two processes win.
 */
function isHeld({ record, mtimeMs }: { record: LockRecord | null; mtimeMs: number }): boolean {
    const age = Date.now() - mtimeMs;
    if (record === null) {
        return age < BEING_WRITTEN_MS;
    }
    const fresh = age < STALE_AFTER_MS;
    if (record.ns !== undefined && record.ns !== currentNamespaceId()) {
        return fresh;
    }
    const currentStart = readProcStartTime(record.pid);
    if (currentStart === null) {
        return false;
    }
    if (currentStart !== undefined && record.procStart != null) {
        return currentStart === record.procStart;
    }
    if (!pidExists(record.pid)) {
        return false;
    }
    return record.heartbeat === true ? fresh : true;
}

/**
 * Locks this process holds, by database path.
 */
const held: Map<string, { token: string; stop: () => void }> = new Map();

function sleepSync(ms: number) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` while holding `<lockPath>.takeover`. Returns `false` without
 * running it if another process holds that file for the whole wait (~1 s).
 */
function withTakeoverMutex(lockPath: string, fn: () => void): boolean {
    const mutexPath = `${lockPath}.takeover`;
    for (let attempt = 0; attempt < 20; attempt++) {
        let fd;
        try {
            fd = openSync(mutexPath, 'wx');
        } catch (err) {
            if (err.code !== 'EEXIST') {
                throw err;
            }
            try {
                if (Date.now() - statSync(mutexPath).mtimeMs > TAKEOVER_STALE_MS) {
                    unlinkSync(mutexPath);
                    continue;
                }
            } catch {
                // Released between our open and stat: retry at once.
                continue;
            }
            sleepSync(50);
            continue;
        }
        try {
            closeSync(fd);
            fn();
        } finally {
            try {
                unlinkSync(mutexPath);
            } catch {
                // Nothing left to clean up.
            }
        }
        return true;
    }
    return false;
}

function heldError(databasePath: string, record: LockRecord | null): Error {
    const where =
        record?.ns !== undefined && record.ns !== currentNamespaceId()
            ? ` on ${record.ns.split('/')[0]}, another container or machine`
            : '';
    return new Error(
        `Another process already has ${databasePath} open (pid ${record?.pid ?? 'unknown'}${where}). ` +
            'Only one `serve`/`pipeline` can run against a database at a time. ' +
            `If you are sure nothing else is using it, delete ${lockPathFor(databasePath)}.`
    );
}

export function isLocked(databasePath: string): { locked: boolean; pid?: number } {
    const existing = readLockFile(lockPathFor(databasePath));
    if (existing && isHeld(existing)) {
        return { locked: true, pid: existing.record?.pid };
    }
    return { locked: false };
}

/**
 * Before `acquireLock`: if the lock belongs to another PID namespace, wait
 * while it might only be a dead container's leftover, so a container that
 * restarts after a hard kill starts once the old lock goes stale instead of
 * exiting. Returns as soon as the lock is free or stale, or as soon as its
 * heartbeat moves (the holder is alive, and `acquireLock` will say so).
 * Same-namespace locks return at once: the pid checks settle those.
 */
export async function waitForForeignLock(
    databasePath: string,
    { pollMs = 2000 }: { pollMs?: number } = {}
): Promise<void> {
    const lockPath = lockPathFor(databasePath);
    const first = readLockFile(lockPath);
    if (!first?.record || first.record.ns === undefined || first.record.ns === currentNamespaceId() || !isHeld(first)) {
        return;
    }
    const waitS = Math.ceil((STALE_AFTER_MS - (Date.now() - first.mtimeMs)) / 1000);
    log.warn(
        `${lockPath} belongs to ${first.record.ns.split('/')[0]}, another container or machine. ` +
            `Waiting up to ${waitS}s to see whether it is still running.`
    );
    for (;;) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- polls until the other holder is gone
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        const current = readLockFile(lockPath);
        if (
            !current ||
            current.record?.token !== first.record.token ||
            current.mtimeMs !== first.mtimeMs ||
            !isHeld(current)
        ) {
            return;
        }
    }
}

/**
 * One heartbeat: refreshes the lock file's mtime if the file is still the lock
 * this process wrote.
 *
 * - `lost`: the file holds another process's lock. That process judged this one stale and took the lock over.
 * - `unknown`: the file could not be read, parsed or touched this time (a network volume's hiccup, a lock another process
 *   is in the middle of writing). Not evidence of a takeover, so the next beat tries again.
 * - A missing file (deleted by hand, or by a takeover that has not written its own yet) is written again with an
 *   exclusive create, so of this process and one taking over, exactly one ends up with the lock.
 *
 * @param content The lock record, as first written
 */
export function beatLock(lockPath: string, token: string, content: string): 'ok' | 'lost' | 'unknown' {
    let raw;
    try {
        raw = readFileSync(lockPath, 'utf8');
    } catch (err) {
        if (err.code !== 'ENOENT') {
            return 'unknown';
        }
        try {
            const fd = openSync(lockPath, 'wx');
            try {
                writeSync(fd, content);
            } finally {
                closeSync(fd);
            }
            return 'ok';
        } catch {
            // Another process created one first; the next beat reads it.
            return 'unknown';
        }
    }
    let record;
    try {
        record = JSON.parse(raw);
    } catch {
        return 'unknown';
    }
    if (record?.token !== token) {
        return 'lost';
    }
    try {
        const now = new Date();
        utimesSync(lockPath, now, now);
    } catch {
        return 'unknown';
    }
    return 'ok';
}

/**
 * Beats every `intervalMs` until the lock is lost, then calls `onLost` once.
 * Runs on the heartbeat worker, or on the main thread if the worker cannot
 * start.
 *
 * `fence`, when given, is the database's shared fence flag (`db/fence.ts`):
 * set here, before `onLost`, so the writer worker stops at its next statement
 * without waiting for the main thread's event loop to hear of the loss.
 *
 * `control` is how the main thread stops the worker without a race (see
 * {@link stopWorkerHeartbeat}): `[STOP]` set means beat no more, and `[BUSY]`
 * is 1 while a beat is under way. A beat claims `BUSY` before it looks at
 * `STOP`, and the main thread sets `STOP` before it looks at `BUSY`, so a beat
 * either sees the stop or is waited for. Without it a beat already under way
 * when the lock was released found the file gone and wrote it back.
 */
export function runLockHeartbeat(
    {
        lockPath,
        token,
        content,
        intervalMs,
        control,
        fence
    }: {
        lockPath: string;
        token: string;
        content: string;
        intervalMs: number;
        control?: Int32Array;
        fence?: Int32Array;
    },
    onLost: () => void
): NodeJS.Timeout {
    const timer = setInterval(() => {
        let result;
        if (control) {
            Atomics.store(control, BUSY, 1);
            try {
                if (Atomics.load(control, STOP) !== 0) {
                    clearInterval(timer);
                    return;
                }
                result = beatLock(lockPath, token, content);
            } finally {
                Atomics.store(control, BUSY, 0);
                Atomics.notify(control, BUSY);
            }
        } else {
            result = beatLock(lockPath, token, content);
        }
        if (result === 'lost') {
            clearInterval(timer);
            if (fence) {
                Atomics.store(fence, 0, 1);
            }
            onLost();
        }
    }, intervalMs);
    return timer;
}

const STOP = 0;
const BUSY = 1;

/**
 * Tells the heartbeat worker to stop and, if a beat is under way, waits for
 * it (at most a second), so the lock file can be deleted right after.
 * Synchronous: `releaseLock` also runs from `process.on('exit')`.
 */
function stopWorkerHeartbeat(control: Int32Array) {
    Atomics.store(control, STOP, 1);
    if (Atomics.load(control, BUSY) !== 0) {
        Atomics.wait(control, BUSY, 1, 1000);
    }
}

/**
 * Keeps the lock's mtime fresh while this process holds it, from a worker
 * thread, so synchronous work on the main thread cannot make a live holder
 * look dead. If the lock is taken over all the same, says so loudly and tells
 * the owner (`onLost`), which shuts the process down.
 *
 * @param content The lock record, as written
 * @returns Stops the heartbeat
 */
function startHeartbeat(
    databasePath: string,
    token: string,
    content: string,
    { onLost, heartbeatMs = HEARTBEAT_MS, fence }: { onLost?: () => void; heartbeatMs?: number; fence?: Int32Array }
): () => void {
    const lockPath = lockPathFor(databasePath);
    const lock = { lockPath, token, content, intervalMs: heartbeatMs, fence };
    let stop: () => void = noop;
    let stopped = false;
    let onMainThread = false;
    const lost = () => {
        stop();
        if (held.get(databasePath)?.token !== token) {
            return;
        }
        held.delete(databasePath);
        log.error(
            `Lost the write lock on ${databasePath}: ${lockPath} now belongs to another process. ` +
                'Only one of them may keep running.'
        );
        onLost?.();
    };
    const beatOnMainThread = () => {
        if (stopped || onMainThread || held.get(databasePath)?.token !== token) {
            return;
        }
        onMainThread = true;
        if (fence) {
            // The fence now waits for this thread's event loop.
            log.warn(
                'The database fence is now set from the main thread: it takes effect only when that thread is free'
            );
        }
        const timer = runLockHeartbeat(lock, lost);
        timer.unref();
        stop = () => clearInterval(timer);
    };
    try {
        const control = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
        // No execArgv: the worker needs none of the main thread's loader hooks.
        const worker = new Worker(new URL('./lock-heartbeat-worker.ts', import.meta.url), {
            workerData: { ...lock, control },
            execArgv: []
        });
        stop = () => {
            stopWorkerHeartbeat(control);
            void worker.terminate();
        };
        worker.on('message', (message) => {
            if (message === 'lost') {
                lost();
            }
        });
        worker.on('error', (err) => {
            if (stopped || onMainThread) {
                return;
            }
            log.warn('The lock heartbeat thread failed; refreshing the lock from the main thread instead', {
                message: err instanceof Error ? err.message : String(err)
            });
            beatOnMainThread();
        });
        // An exit with no 'error' event first would otherwise just stop the beats.
        worker.on('exit', (code) => {
            if (stopped || onMainThread || held.get(databasePath)?.token !== token) {
                return;
            }
            log.warn('The lock heartbeat thread exited; refreshing the lock from the main thread instead', { code });
            beatOnMainThread();
        });
        // After the listeners: adding a 'message' listener refs the worker
        // again, and the heartbeat must not keep a finished process alive.
        worker.unref();
    } catch (err) {
        log.warn('Could not start the lock heartbeat thread; refreshing the lock from the main thread instead', {
            message: err instanceof Error ? err.message : String(err)
        });
        beatOnMainThread();
    }
    return () => {
        stopped = true;
        stop();
    };
}

/**
 * Acquires the lock for `databasePath`, throwing a clear error if another
 * live process already holds it. A stale lock is removed under the takeover
 * mutex and the exclusive create retried, so of two processes racing for
 * one lock exactly one wins.
 *
 * @param [options] `onLost` is called once if another process takes
 *   the lock over while this one holds it; the caller must then stop writing. `fence` is the database's shared
 *   fence flag, set as soon as the loss is found, before `onLost`. `heartbeatMs` is for tests.
 * @throws If another live process holds the lock
 */
export function acquireLock(
    databasePath: string,
    options: { onLost?: () => void; heartbeatMs?: number; fence?: Int32Array } = {}
) {
    const lockPath = lockPathFor(databasePath);
    for (let attempt = 0; attempt < 3; attempt++) {
        const token = randomUUID();
        let fd;
        try {
            fd = openSync(lockPath, 'wx');
        } catch (err) {
            if (err.code !== 'EEXIST') {
                throw err;
            }
        }
        if (fd !== undefined) {
            const content = JSON.stringify({
                pid: process.pid,
                startedAt: new Date().toISOString(),
                procStart: readProcStartTime(process.pid) ?? null,
                ns: currentNamespaceId(),
                token,
                heartbeat: true
            });
            try {
                writeSync(fd, content);
            } finally {
                closeSync(fd);
            }
            // Registered before the heartbeat starts: its handlers check it.
            const entry = { token, stop: () => {} };
            held.set(databasePath, entry);
            entry.stop = startHeartbeat(databasePath, token, content, options);
            return;
        }
        const existing = readLockFile(lockPath);
        if (existing && isHeld(existing)) {
            throw heldError(databasePath, existing.record);
        }
        // Stale, or unreadable. Re-check under the mutex: only a file still
        // judged stale there may be deleted, never one another process has
        // just created in its place.
        let heldBy: { record: LockRecord | null } | undefined;
        const ran = withTakeoverMutex(lockPath, () => {
            const current = readLockFile(lockPath);
            if (current && isHeld(current)) {
                heldBy = current;
                return;
            }
            try {
                unlinkSync(lockPath);
            } catch {
                // Already gone; the next exclusive create decides.
            }
        });
        if (heldBy) {
            throw heldError(databasePath, heldBy.record);
        }
        if (!ran) {
            break;
        }
    }
    throw new Error(
        `Could not acquire the lock for ${databasePath} — a concurrent process is racing to acquire it too.`
    );
}

/**
 * Releases the lock if this process holds it. Safe to call when it doesn't
 * (a command that never called `acquireLock`): another process's lock is
 * never deleted.
 */
export function releaseLock(databasePath: string) {
    const mine = held.get(databasePath);
    if (!mine) {
        return;
    }
    held.delete(databasePath);
    mine.stop();
    const lockPath = lockPathFor(databasePath);
    if (readLockFile(lockPath)?.record?.token !== mine.token) {
        return;
    }
    try {
        unlinkSync(lockPath);
    } catch {
        // Already gone — nothing to do.
    }
}

/**
 * Registers a `process.on('exit', ...)` fallback so the lock is released
 * even if the owning command exits without reaching its own explicit
 * cleanup path (a crash, an uncaught exception). `exit` is the one Node
 * lifecycle event guaranteed to fire synchronously no matter how the
 * process terminates, which is why the release itself has to be the sync
 * `unlinkSync` in `releaseLock` rather than anything async.
 */
export function installLockReleaseOnExit(databasePath: string) {
    process.on('exit', () => releaseLock(databasePath));
}
