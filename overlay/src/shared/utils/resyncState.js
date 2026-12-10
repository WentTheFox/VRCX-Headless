/**
 * Whether the client is rebuilding its state after a gap in the server's sync
 * stream. While it is, the notification store raises no alerts and the game-log
 * backfill does not run, so events the client only now catches up on are not
 * announced as if they had just happened.
 *
 * Fork-owned (VRCX-Headless). Plain module state, read at call time. The
 * headless server never sets it, so its copy of the store behaves as upstream's.
 */

// Far longer than a resync takes. A flag still set after this means a mute
// nobody ended, which would silence every alert until the next reload. Longer
// than the resync's own run limit (`RESYNC_LIMITS.runMs` in
// `shared/link/resync.ts`), which abandons a run that is still rebuilding and
// ends its mute first: clearing the flag here while a rebuild still applies
// what it held would announce old events as new.
export const MAX_RESYNC_MS = 5 * 60 * 1000;

let resyncing = false;
let stuckTimer = null;

export function isResyncing() {
    return resyncing;
}

/**
 * Prefer {@link withResync}, which cannot leave the flag set.
 *
 * @param {boolean} value
 */
export function setResyncing(value) {
    resyncing = Boolean(value);
    clearTimeout(stuckTimer);
    stuckTimer = null;
    if (resyncing) {
        stuckTimer = setTimeout(() => {
            stuckTimer = null;
            resyncing = false;
            console.warn(`Resync flag was still set after ${MAX_RESYNC_MS / 1000} s; cleared it so alerts resume.`);
        }, MAX_RESYNC_MS);
    }
}

/**
 * Runs `fn` with the flag set, and clears it when `fn` settles, also when it throws.
 *
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withResync(fn) {
    setResyncing(true);
    try {
        return await fn();
    } finally {
        setResyncing(false);
    }
}
