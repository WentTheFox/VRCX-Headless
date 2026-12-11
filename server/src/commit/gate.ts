/**
 * The server half of the commit gate: every database write whose result
 * clients must see is announced on the sync channel once it is stored.
 *
 * - A method the database manifest gives a `set` and `returnsRow` publishes the row it returns as `{t: 'row', set,
 *   rows}`: the feed rows, and the game-log rows the server writes from a desktop's log lines, so every client's Game
 *   Log updates live. The bulk join/leave writer publishes its array as one message, and the single writes it makes on
 *   the way publish nothing of their own. It runs in one transaction (`atomic`): one of those writes failing stores
 *   none of them, so no stored row goes unannounced, and device ingest's retry of the line writes them all again.
 * - A method with a `changed` set feeds the `changed` coalescer (`changed.ts`): a friend-log entry, a game-log row
 *   updated by id.
 *
 * Neither is published when the method returns. A client's write over RPC
 * inserts its request record and sends its `COMMIT` after the method, and
 * either can fail; a row announced on return could be one that was rolled
 * back. Both go through `afterCommit`, which the gateway runs once the write
 * is committed and never if it is not.
 *
 * Installed beneath `feed-dedup`: a duplicate it collapses never reaches the
 * method, so it publishes nothing. Wrapped the other way, the gate would
 * publish the first write's row again for every duplicate.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { DB_MANIFEST } from '../../../shared/protocol/db-manifest.ts';
import type { RowSetType } from '../../../shared/protocol/messages.ts';
import { storedRow } from '../../../shared/protocol/row-sets.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import { createChangedPublisher, type ChangedPublisher, type ChangedSet } from './changed.ts';

export type GateMessage =
    | { t: 'row'; set: RowSetType; rows: Record<string, unknown>[] }
    | { t: 'changed'; set: ChangedSet; by: string | null };

export type GatePublish = (message: GateMessage) => unknown;

/** Runs a callback once the current call's writes are committed, and never if they are not. */
export type AfterCommit = (fn: () => void) => void;

/** Called with each gated method's result before it is announced, in the call's own scope, and awaited. */
export type AfterWrite = (method: string, result: unknown) => unknown;

/**
 * Gated methods whose writes must be stored together, `afterWrite`'s included:
 *
 * - The bulk join/leave writer: the rows it announces as one message are only published if all of them are, so a
 *   part-stored call would leave stored rows no client hears of.
 * - The world-join writer: a join the server writes from the API is marked as such by `afterWrite`
 *   (`device/api-rows.ts`), and an unmarked one would be taken for a log's and move an unseen device's replay cursor
 *   past the log's own join.
 */
const ATOMIC_METHODS = new Set(['addGamelogJoinLeaveBulk', 'addGamelogLocationToDatabase']);

/** Set inside a gated method, so the gated methods it calls itself publish nothing of their own. */
const insideGatedCall = new AsyncLocalStorage<true>();

/** The device log line being ingested, if any: a world join written outside one comes from the API path. */
export { currentIngestContext } from '../ingest/context.ts';

/** The client a write was made for, as a `changed` message's `by`; null for the server's own. */
export function changedBy(caller: string = currentCaller()): string | null {
    const prefix = 'client:';
    return caller !== SERVER_CALLER && caller.startsWith(prefix) ? caller.slice(prefix.length) : null;
}

function isRow(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return value !== null && typeof (value as PromiseLike<unknown>)?.then === 'function';
}

/**
 * Wraps the gated methods of `database` in place.
 *
 * @param afterCommit The gateway's `afterCommit`; with a direct connection,
 *   whose statements are stored as they run, a function that calls at once
 * @param afterWrite Sees each gated write's result first, as the call that made it
 * @returns `stop` drops `changed` messages still waiting for their window; `publishChanged` announces a set changed
 *   by a write that is not a gated method
 */
export function installCommitGate(
    database: Record<string, Function>,
    publish: GatePublish,
    {
        afterCommit,
        afterWrite,
        atomic,
        changedWindowMs
    }: {
        afterCommit: AfterCommit;
        afterWrite?: AfterWrite;
        /** Runs `fn` in one transaction; without it (a direct connection) the atomic methods run as they are. */
        atomic?: <T>(fn: () => Promise<T>) => Promise<T>;
        changedWindowMs?: number;
    }
): { stop(): void; publishChanged(set: ChangedSet): void } {
    const changed: ChangedPublisher = createChangedPublisher(publish, { windowMs: changedWindowMs });

    for (const [method, entry] of Object.entries(DB_MANIFEST)) {
        const rowSet = entry.set !== undefined && entry.returnsRow === true ? entry.set : undefined;
        const changedSet = entry.changed;
        const original = database[method];
        if ((rowSet === undefined && changedSet === undefined) || typeof original !== 'function') {
            continue;
        }

        const announce = (result: unknown) => {
            if (rowSet !== undefined) {
                // Only what the table stores: a client's write returns the object the client sent.
                const rows = (Array.isArray(result) ? result : [result])
                    .filter(isRow)
                    .map((row) => storedRow(rowSet, row));
                if (rows.length > 0) {
                    afterCommit(() => publish({ t: 'row', set: rowSet, rows }));
                }
            }
            if (changedSet !== undefined) {
                const by = changedBy();
                afterCommit(() => changed.publishChanged(changedSet, by));
            }
        };

        const isAtomic = atomic !== undefined && ATOMIC_METHODS.has(method);

        database[method] = function commitGate(this: unknown, ...args: unknown[]) {
            if (insideGatedCall.getStore() === true) {
                return original.apply(this, args);
            }
            if (isAtomic) {
                return atomic(async () => {
                    const value = await insideGatedCall.run(true, () => original.apply(this, args));
                    await afterWrite?.(method, value);
                    announce(value);
                    return value;
                });
            }
            const result = insideGatedCall.run(true, () => original.apply(this, args));
            // Kept synchronous for a synchronous method: some callers never await it.
            if (!isThenable(result)) {
                announce(result);
                return result;
            }
            return Promise.resolve(result).then(async (value) => {
                await afterWrite?.(method, value);
                announce(value);
                return value;
            });
        };
    }

    return {
        stop: () => changed.stop(),
        /** A change the server made outside a gated method (an API world join replaced), announced once committed. */
        publishChanged(set) {
            const by = changedBy();
            afterCommit(() => changed.publishChanged(set, by));
        }
    };
}
