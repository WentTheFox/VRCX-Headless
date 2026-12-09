/**
 * `server/src/lock.ts`'s PID lockfile — acquire/release round-trip, stale
 * lock cleanup, and refusal against a genuinely live process.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    acquireLock,
    beatLock,
    currentNamespaceId,
    isLocked,
    releaseLock,
    runLockHeartbeat,
    STALE_AFTER_MS,
    waitForForeignLock
} from '../src/lock.ts';

let dir: string;
let databasePath: string;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-lock-'));
    databasePath = path.join(dir, 'VRCX.sqlite3');
    writeFileSync(databasePath, '');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe('acquireLock / releaseLock', () => {
    it('acquires an uncontested lock and writes pid/startedAt', () => {
        acquireLock(databasePath);
        const lockPath = `${databasePath}.lock`;
        expect(existsSync(lockPath)).toBe(true);
        const contents = JSON.parse(readFileSync(lockPath, 'utf8'));
        expect(contents.pid).toBe(process.pid);
        expect(typeof contents.startedAt).toBe('string');
    });

    it('releasing removes the lockfile', () => {
        acquireLock(databasePath);
        releaseLock(databasePath);
        expect(existsSync(`${databasePath}.lock`)).toBe(false);
    });

    it('release is a safe no-op when nothing was ever locked', () => {
        expect(() => releaseLock(databasePath)).not.toThrow();
    });

    it('refuses to acquire while the current process already holds it', () => {
        acquireLock(databasePath);
        // process.pid (ours) is alive by definition, so this must be
        // treated as a live, contended lock, not a stale one.
        expect(() => acquireLock(databasePath)).toThrow(/already has/i);
        releaseLock(databasePath);
    });

    it('refuses to acquire when another live pid holds it', () => {
        // Our parent process (the test runner) is alive and never our own
        // pid on every platform, so isProcessAlive(process.ppid) === true
        // without needing to spawn a real child process for this test.
        // (pid 1 would only be alive on Unix.)
        writeFileSync(
            `${databasePath}.lock`,
            JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() })
        );
        expect(() => acquireLock(databasePath)).toThrow(/already has/i);
    });

    it('cleans up a stale lock (dead pid) and acquires successfully', () => {
        // A pid this large is essentially guaranteed not to exist.
        const deadPid = 999999;
        writeFileSync(
            `${databasePath}.lock`,
            JSON.stringify({
                pid: deadPid,
                startedAt: new Date().toISOString()
            })
        );
        expect(() => acquireLock(databasePath)).not.toThrow();
        const contents = JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8'));
        expect(contents.pid).toBe(process.pid);
    });

    it('treats an old unparsable lockfile as stale and acquires over it', () => {
        const lockPath = `${databasePath}.lock`;
        writeFileSync(lockPath, 'not json at all');
        const old = new Date(Date.now() - 60_000);
        utimesSync(lockPath, old, old);
        expect(() => acquireLock(databasePath)).not.toThrow();
        releaseLock(databasePath);
    });

    it('does not delete a lock another process is still writing', () => {
        // Between another process's exclusive create and its write, the
        // file is empty. Deleting it there lets both processes win.
        writeFileSync(`${databasePath}.lock`, '');
        expect(() => acquireLock(databasePath)).toThrow(/already has/i);
        expect(existsSync(`${databasePath}.lock`)).toBe(true);
    });

    it('writes procStart alongside pid/startedAt', () => {
        acquireLock(databasePath);
        const contents = JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8'));
        // null on a platform without /proc (procStart stays a graceful
        // no-op there — see isProcessAlive's kill-based fallback), a
        // non-empty string on Linux.
        expect(contents.procStart === null || typeof contents.procStart === 'string').toBe(true);
    });

    // The start-time identity check reads /proc/<pid>/stat, so it only exists
    // where procfs does; elsewhere isProcessAlive falls back to kill(pid, 0).
    it.skipIf(!existsSync('/proc/self/stat'))(
        'reclaims a lock whose pid was reused by an unrelated process (the container-restart bug)',
        () => {
            // Reproduces a real deployment failure: serve is SIGKILLed/OOM-killed
            // instead of exiting cleanly, so the lockfile survives on the
            // bind-mounted data volume with the old container's pid. A fresh
            // container gets its own pid namespace, and its own main process
            // can easily land on the exact same pid (most commonly pid 1) —
            // which a plain kill(pid, 0) can't distinguish from "still the same
            // process". Simulated here by claiming our own (definitely alive)
            // pid, but with a procStart that cannot possibly match our real one.
            writeFileSync(
                `${databasePath}.lock`,
                JSON.stringify({
                    pid: process.pid,
                    startedAt: new Date().toISOString(),
                    procStart: 'not-our-actual-start-time'
                })
            );
            expect(() => acquireLock(databasePath)).not.toThrow();
            const contents = JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8'));
            expect(contents.pid).toBe(process.pid);
        }
    );

    it('still refuses when pid and procStart both genuinely match the current process', () => {
        acquireLock(databasePath);
        const held = JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8'));
        releaseLock(databasePath);
        // Re-seed the exact lock our own acquire just wrote (same pid, same
        // real procStart) to simulate re-checking against a still-live
        // holder rather than relying on acquireLock's own write.
        writeFileSync(`${databasePath}.lock`, JSON.stringify(held));
        expect(() => acquireLock(databasePath)).toThrow(/already has/i);
    });
});

/**
 * Writes a lock as another process would, with its mtime `ageMs` in the past.
 */
function writeForeignLock(record: Record<string, unknown>, ageMs: number = 0) {
    const lockPath = `${databasePath}.lock`;
    writeFileSync(
        lockPath,
        JSON.stringify({
            startedAt: new Date().toISOString(),
            procStart: '12345',
            token: 'someone-else',
            heartbeat: true,
            ...record
        })
    );
    const when = new Date(Date.now() - ageMs);
    utimesSync(lockPath, when, when);
}

describe('locks across PID namespaces (containers on one volume)', () => {
    // pid 1 with a start time from another kernel namespace: here it is
    // either our own init or missing, and neither says anything about the
    // other container's process.
    const otherContainer = { pid: 1, ns: 'other-container/pid:[4026532999]' };

    it('refuses while another namespace keeps its lock fresh', () => {
        writeForeignLock(otherContainer);
        expect(() => acquireLock(databasePath)).toThrow(/already has.*another container/i);
        expect(isLocked(databasePath)).toEqual({ locked: true, pid: 1 });
    });

    it('takes over a lock from another namespace once its heartbeat stops', () => {
        writeForeignLock(otherContainer, STALE_AFTER_MS + 1000);
        expect(isLocked(databasePath)).toEqual({ locked: false });
        expect(() => acquireLock(databasePath)).not.toThrow();
        const contents = JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8'));
        expect(contents.pid).toBe(process.pid);
        expect(contents.ns).toBe(currentNamespaceId());
        releaseLock(databasePath);
    });

    it('never deletes a lock this process does not hold', () => {
        writeForeignLock(otherContainer);
        releaseLock(databasePath);
        expect(existsSync(`${databasePath}.lock`)).toBe(true);
    });

    it('does not delete a lock another process took over from it', () => {
        acquireLock(databasePath);
        writeForeignLock(otherContainer);
        releaseLock(databasePath);
        expect(JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8')).token).toBe('someone-else');
    });

    it('waits for a takeover in progress instead of deleting under it', () => {
        writeForeignLock(otherContainer, STALE_AFTER_MS + 1000);
        // Another process is mid-takeover of the same stale lock.
        writeFileSync(`${databasePath}.lock.takeover`, '');
        expect(() => acquireLock(databasePath)).toThrow(/racing/i);
        expect(JSON.parse(readFileSync(`${databasePath}.lock`, 'utf8')).token).toBe('someone-else');
    });

    it('clears a takeover file left by a crash', () => {
        writeForeignLock(otherContainer, STALE_AFTER_MS + 1000);
        const mutexPath = `${databasePath}.lock.takeover`;
        writeFileSync(mutexPath, '');
        const old = new Date(Date.now() - 60_000);
        utimesSync(mutexPath, old, old);
        expect(() => acquireLock(databasePath)).not.toThrow();
        expect(existsSync(mutexPath)).toBe(false);
        releaseLock(databasePath);
    });
});

describe('waitForForeignLock', () => {
    const otherContainer = { pid: 1, ns: 'old-container/pid:[4026532999]' };

    it('returns at once when there is no lock or it is this namespace', async () => {
        await expect(waitForForeignLock(databasePath, { pollMs: 5 })).resolves.toBeUndefined();
        writeForeignLock({ pid: process.pid, ns: currentNamespaceId() });
        await expect(waitForForeignLock(databasePath, { pollMs: 5 })).resolves.toBeUndefined();
    });

    it('returns once the holder in another namespace shows it is alive', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        writeForeignLock(otherContainer, 5000);
        const waiting = waitForForeignLock(databasePath, { pollMs: 5 });
        const now = new Date();
        utimesSync(`${databasePath}.lock`, now, now);
        await waiting;
        expect(() => acquireLock(databasePath)).toThrow(/already has/i);
        vi.restoreAllMocks();
    });

    it("waits for a dead container's lock to go stale, then lets acquire take it", async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        // 200 ms short of stale: the wait has to outlast it.
        writeForeignLock(otherContainer, STALE_AFTER_MS - 200);
        const started = Date.now();
        await waitForForeignLock(databasePath, { pollMs: 50 });
        expect(Date.now() - started).toBeGreaterThanOrEqual(150);
        expect(() => acquireLock(databasePath)).not.toThrow();
        releaseLock(databasePath);
        vi.restoreAllMocks();
    });
});

describe('heartbeat', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('a pid reused by another process does not keep a stale lock (no procfs needed)', () => {
        // Same namespace, pid alive (our parent), but nothing has refreshed
        // the lock for over STALE_AFTER_MS: the writer is gone.
        writeForeignLock({ pid: process.ppid, ns: currentNamespaceId(), procStart: null }, STALE_AFTER_MS + 1000);
        expect(() => acquireLock(databasePath)).not.toThrow();
        releaseLock(databasePath);
    });

    it('keeps the lock fresh while held, even while the main thread is busy', () => {
        acquireLock(databasePath, { heartbeatMs: 20 });
        const lockPath = `${databasePath}.lock`;
        const old = new Date(Date.now() - STALE_AFTER_MS * 2);
        utimesSync(lockPath, old, old);
        // Hold the event loop: a timer on this thread could not fire.
        const until = Date.now() + 5000;
        while (Date.now() < until && Date.now() - statSync(lockPath).mtimeMs >= STALE_AFTER_MS) {
            // busy
        }
        expect(Date.now() - statSync(lockPath).mtimeMs).toBeLessThan(STALE_AFTER_MS);
        releaseLock(databasePath);
    });

    it('tells its owner when another process took the lock over, and stops touching it', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const onLost = vi.fn();
        acquireLock(databasePath, { heartbeatMs: 20, onLost });
        writeForeignLock({ pid: 1, ns: 'other' }, STALE_AFTER_MS * 2);
        const before = statSync(`${databasePath}.lock`).mtimeMs;
        await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 5000 });
        expect(errors).toHaveBeenCalledWith(expect.stringMatching(/Lost the write lock/));
        expect(statSync(`${databasePath}.lock`).mtimeMs).toBe(before);
        // No longer held: a release must leave the other process's lock alone.
        releaseLock(databasePath);
        expect(existsSync(`${databasePath}.lock`)).toBe(true);
    });

    it('does not write the lock back after a release', async () => {
        // Beats as often as the timer allows, so one is likely under way at the release.
        acquireLock(databasePath, { heartbeatMs: 1 });
        await new Promise((resolve) => setTimeout(resolve, 30));
        releaseLock(databasePath);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(existsSync(`${databasePath}.lock`)).toBe(false);
    });

    it('stops a beat that sees the stop flag before it touches the file', () => {
        const lockPath = `${databasePath}.lock`;
        const control = new Int32Array(new SharedArrayBuffer(8));
        Atomics.store(control, 0, 1);
        vi.useFakeTimers();
        try {
            const onLost = vi.fn();
            runLockHeartbeat({ lockPath, token: 'mine', content: '{"token":"mine"}', intervalMs: 10, control }, onLost);
            vi.advanceTimersByTime(50);
            // The file was missing: a beat would have created it.
            expect(existsSync(lockPath)).toBe(false);
            expect(Atomics.load(control, 1)).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('sets the database fence when the lock is lost, before telling its owner', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fence = new Int32Array(new SharedArrayBuffer(4));
        let fencedAtLoss: number | null = null;
        const onLost = vi.fn(() => {
            fencedAtLoss = Atomics.load(fence, 0);
        });
        acquireLock(databasePath, { heartbeatMs: 20, onLost, fence });
        writeForeignLock({ pid: 1, ns: 'other' });
        await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 5000 });
        expect(fencedAtLoss).toBe(1);
        expect(errors).toHaveBeenCalledWith(expect.stringMatching(/Lost the write lock/));
    });

    it('leaves the fence alone while the lock is held', async () => {
        const fence = new Int32Array(new SharedArrayBuffer(4));
        acquireLock(databasePath, { heartbeatMs: 5, fence });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(Atomics.load(fence, 0)).toBe(0);
        releaseLock(databasePath);
    });

    it('sets the fence from the main thread when the heartbeat thread cannot start, and says so', async () => {
        vi.resetModules();
        vi.doMock('node:worker_threads', () => ({
            Worker: function Worker() {
                throw new Error('no threads here');
            }
        }));
        try {
            const lock = await import('../src/lock.ts');
            // `log.warn` and `log.error` both write to stderr.
            const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
            const fence = new Int32Array(new SharedArrayBuffer(4));
            const onLost = vi.fn();
            lock.acquireLock(databasePath, { heartbeatMs: 20, onLost, fence });
            const logged = stderr.mock.calls.map((call) => String(call[0])).join('\n');
            expect(logged).toMatch(/refreshing the lock from the main thread/);
            expect(logged).toMatch(/fence is now set from the main thread/);
            writeForeignLock({ pid: 1, ns: 'other' });
            await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 5000 });
            expect(Atomics.load(fence, 0)).toBe(1);
        } finally {
            vi.doUnmock('node:worker_threads');
            vi.resetModules();
        }
    });

    it('does not keep a finished process alive', () => {
        const script = [
            `import { acquireLock } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../src/lock.ts')).href)};`,
            `acquireLock(${JSON.stringify(databasePath)});`
        ].join('\n');
        const started = Date.now();
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            timeout: 10_000,
            encoding: 'utf8'
        });
        expect(result.signal, result.stderr).toBeNull();
        expect(result.status, result.stderr).toBe(0);
        expect(Date.now() - started).toBeLessThan(10_000);
    });
});

describe('beatLock', () => {
    const lockPath = () => `${databasePath}.lock`;
    const content = JSON.stringify({ pid: process.pid, token: 'mine', heartbeat: true });

    it('refreshes a lock that is still its own', () => {
        writeFileSync(lockPath(), content);
        const old = new Date(Date.now() - STALE_AFTER_MS * 2);
        utimesSync(lockPath(), old, old);
        expect(beatLock(lockPath(), 'mine', content)).toBe('ok');
        expect(Date.now() - statSync(lockPath()).mtimeMs).toBeLessThan(STALE_AFTER_MS);
    });

    it("reports another process's lock as lost, without touching it", () => {
        writeForeignLock({ pid: 1, ns: 'other' }, STALE_AFTER_MS * 2);
        const before = statSync(lockPath()).mtimeMs;
        expect(beatLock(lockPath(), 'mine', content)).toBe('lost');
        expect(statSync(lockPath()).mtimeMs).toBe(before);
    });

    it('does not take a file it cannot parse for a takeover', () => {
        writeFileSync(lockPath(), '');
        expect(beatLock(lockPath(), 'mine', content)).toBe('unknown');
    });

    it('writes its lock again when the file was deleted', () => {
        expect(beatLock(lockPath(), 'mine', content)).toBe('ok');
        expect(readFileSync(lockPath(), 'utf8')).toBe(content);
    });
});

describe('isLocked', () => {
    it('reports unlocked when no lockfile exists', () => {
        expect(isLocked(databasePath)).toEqual({ locked: false });
    });

    it('reports locked with the pid when a live process holds it', () => {
        acquireLock(databasePath);
        expect(isLocked(databasePath)).toEqual({
            locked: true,
            pid: process.pid
        });
        releaseLock(databasePath);
    });

    it('reports unlocked for a stale lock without removing it', () => {
        const deadPid = 999999;
        writeFileSync(
            `${databasePath}.lock`,
            JSON.stringify({
                pid: deadPid,
                startedAt: new Date().toISOString()
            })
        );
        expect(isLocked(databasePath)).toEqual({ locked: false });
        // isLocked is a peek, not a cleanup -- the stale file is still there.
        expect(existsSync(`${databasePath}.lock`)).toBe(true);
    });
});
