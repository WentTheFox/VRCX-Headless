/**
 * The database fence as one flag in shared memory, so every thread sees it at
 * once: the lock's heartbeat thread sets it the moment it finds the write lock
 * taken over, and the writer worker reads it before every statement. A fence
 * sent as a message would queue behind the statements already posted to the
 * worker, and they would all run first.
 *
 * One flag per process, created at import. Imports nothing, so the heartbeat
 * and writer workers can load it without the server's loader hooks.
 */

/** `[0]` is 1 once the database is fenced. */
export const fenceFlag: Int32Array = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/** What every statement fails with once the fence is set. */
export const FENCE_MESSAGE = 'This process lost the database write lock to another one; it no longer writes';

export function isFenced(flag: Int32Array = fenceFlag): boolean {
    return Atomics.load(flag, 0) !== 0;
}

export function setFence(flag: Int32Array = fenceFlag) {
    Atomics.store(flag, 0, 1);
}

/** For tests. */
export function resetFence(flag: Int32Array = fenceFlag) {
    Atomics.store(flag, 0, 0);
}
