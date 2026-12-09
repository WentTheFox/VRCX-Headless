/**
 * Whether the client is rebuilding its state after a gap in the server's sync
 * stream. While it is, the notification store raises no alerts and the game-log
 * backfill does not run, so events the client only now catches up on are not
 * announced as if they had just happened.
 *
 * Fork-owned (VRCX-Headless). Plain module state, read at call time. The
 * headless server never sets it, so its copy of the store behaves as upstream's.
 */
let resyncing = false;

export function isResyncing() {
    return resyncing;
}

/**
 * @param {boolean} value
 */
export function setResyncing(value) {
    resyncing = Boolean(value);
}
