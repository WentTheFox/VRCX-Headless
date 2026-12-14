/**
 * Keeps upstream's own player-list loader from running on the server.
 * Upstream calls `tryLoadPlayerList` when the friends list loads with the
 * game running (`src/stores/gameLog/index.js`); on the server that is the
 * restored session after a restart, and the loader's window (at most 500
 * rows, from the last day) can rebuild the wrong instance or miss it. The
 * server rebuilds the instance itself (`rebuild.ts`), so the facade call the
 * loader reads, `getGamelogDatabase` (its only caller), returns no rows for the
 * server's own calls and the loader stops there. A client's call gets
 * upstream's answer: the caller is told apart as the feed dedup does
 * (`server/src/rpc-caller.ts`).
 */
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';

export function installServerPlayerListGuard(database: Record<string, any>): void {
    const original = database.getGamelogDatabase;
    if (typeof original !== 'function') {
        return;
    }
    database.getGamelogDatabase = function getGamelogDatabase(this: unknown, ...args: unknown[]) {
        if (currentCaller() === SERVER_CALLER) {
            return Promise.resolve([]);
        }
        return original.apply(this, args);
    };
}
