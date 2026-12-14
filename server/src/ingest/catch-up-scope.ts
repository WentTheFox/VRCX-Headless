/**
 * Marks the server's own catch-up after it lost VRChat: upstream's refresh
 * when the pipeline reconnects after an unexpected close, and the fetches of
 * a sign-in after the session ended. What those requests learn reaches
 * clients as `observed` messages tagged `catchUp`, which clients apply with
 * alerts muted: every client missed the same frames, and would otherwise
 * announce what changed meanwhile as if it had just happened.
 *
 * The mark follows the work through `AsyncLocalStorage`, so a request the
 * catch-up starts is tagged however deep it is made. It lapses after a while,
 * because the catch-up can start timers that live on (a polling loop) and
 * must not tag what they do later.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Far longer than a catch-up's fetches take. */
export const CATCH_UP_WINDOW_MS = 2 * 60 * 1000;

const storage = new AsyncLocalStorage<{ openedAt: number }>();

/** Runs `fn`, and the work it starts, as the server's catch-up. */
export function runAsCatchUp<T>(fn: () => T, now: () => number = Date.now): T {
    return storage.run({ openedAt: now() }, fn);
}

/** Whether the current work is the server's catch-up. */
export function isCatchUp(now: () => number = Date.now): boolean {
    const scope = storage.getStore();
    return scope !== undefined && now() - scope.openedAt < CATCH_UP_WINDOW_MS;
}
