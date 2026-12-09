/**
 * The main-thread half of the database: what `window.SQLite` points at when
 * the writer worker (`writer-client.ts`) owns the connection. The contract is
 * the in-process shim's, unchanged: the same four methods, the same results
 * and the driver's own error text, each as a promise, which
 * `src/services/sqlite.js` (the only caller) already awaits.
 *
 * The gateway holds statements itself and keeps at most `maxInFlight` posted
 * to the worker, which runs them first in, first out. Which one it posts next
 * follows these rules:
 *
 * - **Transactions.** A transaction belongs to the call scope that issued its `BEGIN` (`scopes.ts`). A `BEGIN` is posted
 *   only when nothing else is in flight, and while it is pending nothing else is posted: a statement of another scope
 *   posted just before it would otherwise run inside the new transaction. While the transaction is open only its
 *   owner's statements are posted; everyone else's, a second caller's `BEGIN` included, wait until a reply reports it
 *   closed. The owner's own `BEGIN` waits for its statements in flight the same way (its `COMMIT` may be one of them);
 *   a second `BEGIN` inside its open transaction then fails as SQLite fails it.
 * - **Unknown owner.** A transaction opened by a statement other than `BEGIN`, or by a `BEGIN` with no scope, has no
 *   known owner. It is noticed from the worker's reply, and statements from any caller run inside it, as they always
 *   have.
 * - **Stalls.** If others are waiting and the owner sends nothing for `stallMs` after the worker answered its last
 *   statement, the transaction is rolled back and the owner's later statements are rejected (its `ROLLBACK` is a
 *   no-op), so its `COMMIT` fails and the method reports the error. An owner statement still running counts as
 *   activity: with a worker one statement can take longer than the limit.
 * - **Priority.** With no transaction open, interactive work (`runInLane('interactive')`: pipeline frames, client
 *   requests) is posted before background work. Within one scope statements keep the order they were issued in; across
 *   scopes they may interleave.
 * - **Closed scopes.** A statement that carries a scope whose call has settled is a separate caller: it owns nothing and
 *   no transaction waits for it.
 * - **Shutdown.** After `stopAccepting()`, new statements are refused with a {@link ShutdownError}.
 */
import { clearTimeout, setTimeout } from 'node:timers';

import { log } from '../log.ts';
import { normaliseArgs, type BindValue, type SQLiteArgs, type StatementMethod } from './driver.ts';
import { GatewayStats, type GatewayFigures } from './gateway-stats.ts';
import { callScope, currentLane, type Lane, type Scope } from './scopes.ts';
import type { WriterReply } from './worker-protocol.ts';
import { replyError, type WriterCall, type WriterClient } from './writer-client.ts';

/** How long an open transaction's owner may send nothing, while others wait, before it is rolled back. */
export const TRANSACTION_STALL_MS = 5000;

/** Statements posted to the worker at once. */
export const MAX_IN_FLIGHT = 4;

const BEGIN = /^\s*BEGIN\b/i;
const ROLLBACK = /^\s*ROLLBACK\s*;?\s*$/i;

export const STALLED_MESSAGE =
    'The transaction this statement belongs to was rolled back: it stalled while other statements waited';

/** A statement refused because the server is shutting down. */
export class ShutdownError extends Error {
    constructor(message = 'The database is shutting down; the statement was not run') {
        super(message);
        this.name = 'ShutdownError';
    }
}

/**
 * A statement may wait a while before it is posted: binary values are copied,
 * so a caller reusing its buffer meanwhile does not change what is written.
 */
function copyBinary(params: Record<string, BindValue> | undefined): Record<string, BindValue> | undefined {
    if (params === undefined) {
        return undefined;
    }
    for (const [key, value] of Object.entries(params)) {
        if (value instanceof Uint8Array) {
            params[key] = new Uint8Array(value);
        }
    }
    return params;
}

type Held = {
    kind: 'statement' | 'exec';
    method?: StatementMethod;
    sql: string;
    args?: Record<string, BindValue>;
    /** Undefined for a caller with no scope, or one whose scope had closed */
    scope: Scope | undefined;
    lane: Lane;
    isBegin: boolean;
    heldAt: number;
    resolve: (value: unknown) => void;
    reject: (err: unknown) => void;
};

export type GatewayOptions = {
    maxInFlight?: number;
    stallMs?: number;
    /** Start the event-loop monitor and the periodic log line (off in tests that make many gateways) */
    monitor?: boolean;
    now?: () => number;
};

export class Gateway {
    #writer: WriterClient;
    #maxInFlight: number;
    #stallMs: number;
    #stats: GatewayStats;
    #now: () => number;

    #held: Held[] = [];
    #inFlight = 0;
    /** The open transaction's owner's statements in flight */
    #ownerInFlight = 0;
    /** As of the latest reply */
    #txOpen = false;
    /** The open transaction's owner; null when none is open or its owner is not known */
    #txOwner: Scope | null = null;
    /** A `BEGIN` chosen to go next, waiting for the statements in flight to finish */
    #beginWaiting: Held | null = null;
    /** A `BEGIN` posted and not yet answered */
    #beginInFlight: Held | null = null;
    /** Set while the gateway's own `ROLLBACK` of a stalled transaction is in flight */
    #rollingBack = false;
    /** When the worker last answered a statement of the open transaction's owner */
    #ownerActiveAt = 0;
    #expired: WeakSet<Scope> = new WeakSet();
    #stallTimer: ReturnType<typeof setTimeout> | null = null;
    #accepting = true;
    /** Set once the writer has closed or died: nothing can be posted again */
    #dead: Error | null = null;
    #idleWaiters: (() => void)[] = [];

    constructor(
        writer: WriterClient,
        { maxInFlight = MAX_IN_FLIGHT, stallMs = TRANSACTION_STALL_MS, monitor = true, now }: GatewayOptions = {}
    ) {
        this.#writer = writer;
        this.#maxInFlight = Math.max(1, maxInFlight);
        this.#stallMs = stallMs;
        this.#stats = new GatewayStats(now ? { now } : {});
        this.#now = this.#stats.now;
        if (monitor) {
            this.#stats.start(() => this.#describe());
        }
        writer.onExit((err) => this.#die(err));
    }

    Execute(sql: string, args: SQLiteArgs = null): Promise<any[][]> {
        return this.#submit('statement', 'Execute', sql, args) as Promise<any[][]>;
    }

    ExecuteJson(sql: string, args: SQLiteArgs = null): Promise<string> {
        return this.#submit('statement', 'ExecuteJson', sql, args) as Promise<string>;
    }

    ExecuteNonQuery(sql: string, args: SQLiteArgs = null): Promise<number> {
        return this.#submit('statement', 'ExecuteNonQuery', sql, args) as Promise<number>;
    }

    ExecuteInsert(sql: string, args: SQLiteArgs = null): Promise<number> {
        return this.#submit('statement', 'ExecuteInsert', sql, args) as Promise<number>;
    }

    /** SQL the server runs for itself (a pragma, a checkpoint), under the same rules as any statement. */
    async exec(sql: string): Promise<void> {
        await this.#submit('exec', undefined, sql, undefined);
    }

    /** Whether a transaction is open, as of the worker's latest reply. */
    get inTransaction() {
        return this.#txOpen;
    }

    /** Refuses every statement from now on with a {@link ShutdownError}. Those already held still run. */
    stopAccepting() {
        this.#accepting = false;
    }

    /** Resolves once nothing is held or in flight. */
    idle(): Promise<void> {
        if (this.#held.length === 0 && this.#inFlight === 0) {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.#idleWaiters.push(resolve));
    }

    stats(): GatewayFigures {
        return this.#stats.snapshot(this.#describe());
    }

    #describe() {
        // Interactive work goes first, so background work can wait long: this shows how long.
        const oldestBackground = this.#held.find((item) => item.lane === 'background');
        return {
            queueDepth: this.#held.length,
            inFlight: this.#inFlight,
            oldestBackgroundWaitMs: oldestBackground === undefined ? 0 : this.#now() - oldestBackground.heldAt
        };
    }

    /** Waits for what is held and in flight, then closes the worker. */
    async close(): Promise<void> {
        this.stopAccepting();
        await this.idle();
        this.#clearStallTimer();
        this.#stats.stop();
        await this.#writer.close();
    }

    #submit(kind: 'statement' | 'exec', method: StatementMethod | undefined, sql: string, args: SQLiteArgs) {
        if (this.#dead !== null) {
            return Promise.reject(this.#dead);
        }
        if (!this.#accepting) {
            return Promise.reject(new ShutdownError());
        }
        const inherited = callScope.getStore();
        const scope = inherited !== undefined && !inherited.closed ? inherited : undefined;
        if (scope !== undefined && this.#expired.has(scope)) {
            return ROLLBACK.test(sql) ? Promise.resolve(0) : Promise.reject(new Error(STALLED_MESSAGE));
        }
        let params: Record<string, BindValue> | undefined;
        try {
            // Now, not when posted: a bad bind fails at once, and a caller
            // that changes its arguments afterwards changes nothing here.
            params = kind === 'statement' ? copyBinary(normaliseArgs(args)) : undefined;
        } catch (err) {
            return Promise.reject(err);
        }
        const promise = new Promise((resolve, reject) => {
            this.#held.push({
                kind,
                method,
                sql,
                args: params,
                scope,
                lane: currentLane(),
                isBegin: scope !== undefined && BEGIN.test(sql),
                heldAt: this.#now(),
                resolve,
                reject
            });
        });
        this.#pump();
        return promise;
    }

    /** Whether `item` belongs to the open transaction's known owner. */
    #isOwners(item: Held) {
        return this.#txOpen && this.#txOwner !== null && item.scope === this.#txOwner;
    }

    /** Removes a held statement, about to be posted or settled. */
    #take(index: number): Held {
        const [item] = this.#held.splice(index, 1);
        if (item === this.#beginWaiting) {
            this.#beginWaiting = null;
        }
        return item;
    }

    /** Whether `item` counts as the transaction owner's: of the open transaction, or of a BEGIN still in flight. */
    #countsAsOwner(item: Held) {
        return (
            this.#isOwners(item) ||
            (this.#beginInFlight !== null && item.scope !== undefined && item.scope === this.#beginInFlight.scope)
        );
    }

    /** Posts held statements while there is room and the rules allow. */
    #pump() {
        if (this.#dead !== null) {
            return;
        }
        while (this.#inFlight < this.#maxInFlight && this.#held.length > 0) {
            const index = this.#nextIndex();
            if (index === -1) {
                break;
            }
            const item = this.#held[index];
            if (item.scope !== undefined && this.#expired.has(item.scope)) {
                // Its transaction was rolled back while it waited.
                this.#take(index);
                if (ROLLBACK.test(item.sql)) {
                    item.resolve(0);
                } else {
                    item.reject(new Error(STALLED_MESSAGE));
                }
                continue;
            }
            // Every BEGIN, the owner's included: one sent behind the owner's
            // unanswered COMMIT would otherwise let another caller's statement
            // be posted after it, into the owner's next transaction.
            if (item.isBegin) {
                if (this.#inFlight > 0) {
                    // Sent alone: wait for what is in flight, and let nothing overtake it.
                    this.#beginWaiting = item;
                    break;
                }
                this.#take(index);
                this.#beginInFlight = item;
                this.#post(item, true);
                break;
            }
            this.#take(index);
            this.#post(item, this.#countsAsOwner(item));
        }
        this.#updateStallTimer();
        this.#notifyIfIdle();
    }

    /**
     * Which held statement may be posted next.
     *
     * @returns Its index; -1 while everything held has to wait
     */
    #nextIndex(): number {
        if (this.#rollingBack) {
            return -1;
        }
        if (this.#beginInFlight !== null) {
            const owner = this.#beginInFlight.scope;
            return this.#held.findIndex((item) => item.scope === owner);
        }
        if (this.#beginWaiting !== null) {
            return this.#held.indexOf(this.#beginWaiting);
        }
        if (this.#txOpen && this.#txOwner !== null) {
            const index = this.#held.findIndex((item) => item.scope === this.#txOwner);
            if (index !== -1) {
                return index;
            }
            if (this.#ownerInFlight === 0 && this.#now() - this.#ownerActiveAt >= this.#stallMs) {
                this.#rollBackStalled();
            }
            return -1;
        }
        return this.#byPriority();
    }

    /** The first interactive statement, or else the first held; never ahead of an earlier one of its own scope. */
    #byPriority(): number {
        const interactive = this.#held.findIndex((item) => item.lane === 'interactive');
        if (interactive <= 0) {
            return 0;
        }
        const { scope } = this.#held[interactive];
        if (scope === undefined) {
            return interactive;
        }
        return this.#held.findIndex((item) => item.scope === scope);
    }

    #post(item: Held, countsAsOwner: boolean) {
        this.#inFlight += 1;
        if (countsAsOwner) {
            this.#ownerInFlight += 1;
        }
        const postedAt = this.#now();
        const call: WriterCall =
            item.kind === 'exec'
                ? { kind: 'exec', sql: item.sql }
                : { kind: 'statement', method: item.method, sql: item.sql, args: item.args };
        this.#writer.post(call).then(
            (reply) => this.#onReply(item, reply, postedAt, countsAsOwner),
            (err) => this.#onFailure(item, err, countsAsOwner)
        );
    }

    #onReply(item: Held, reply: WriterReply, postedAt: number, countsAsOwner: boolean) {
        this.#inFlight -= 1;
        if (countsAsOwner) {
            this.#ownerInFlight -= 1;
        }
        const now = this.#now();
        this.#stats.record(item.lane, now - postedAt, postedAt - item.heldAt);
        if (item === this.#beginInFlight) {
            this.#beginInFlight = null;
        }
        const wasOpen = this.#txOpen;
        this.#txOpen = reply.inTransaction;
        if (!reply.inTransaction) {
            this.#txOwner = null;
        } else if (!wasOpen) {
            // Only a BEGIN names its owner; anything else opened it on nobody's behalf.
            this.#txOwner = item.isBegin && item.scope !== undefined ? item.scope : null;
            this.#ownerActiveAt = now;
        } else if (item.scope !== undefined && item.scope === this.#txOwner) {
            this.#ownerActiveAt = now;
        }
        if (reply.ok === false) {
            item.reject(replyError(reply));
        } else {
            item.resolve(reply.result);
        }
        this.#pump();
    }

    /** The worker closed or died: the statement never ran, or its outcome is unknown. */
    #onFailure(item: Held, err: unknown, countsAsOwner: boolean) {
        this.#inFlight -= 1;
        if (countsAsOwner) {
            this.#ownerInFlight -= 1;
        }
        if (item === this.#beginInFlight) {
            this.#beginInFlight = null;
        }
        item.reject(err);
        // A post fails only when the writer has closed or died.
        this.#die(err instanceof Error ? err : new Error(String(err)));
        this.#notifyIfIdle();
    }

    /**
     * The writer is gone: everything held fails, and nothing is posted again.
     * Retrying would only fail again, forever.
     */
    #die(cause: Error) {
        if (this.#dead !== null) {
            return;
        }
        this.#dead = new Error(`The database writer is gone: ${cause.message}`);
        this.#clearStallTimer();
        this.#beginWaiting = null;
        const held = this.#held;
        this.#held = [];
        for (const item of held) {
            item.reject(this.#dead);
        }
        this.#notifyIfIdle();
    }

    #rollBackStalled() {
        const owner = this.#txOwner;
        log.error(
            `A database transaction stayed open for ${this.#stallMs} ms with no statement from the call that began ` +
                `it while ${this.#held.length} other statement(s) waited. Rolled it back; that call will fail.`
        );
        this.#expired.add(owner);
        this.#rollingBack = true;
        this.#clearStallTimer();
        const settle = (ok: boolean, message?: string) => {
            this.#rollingBack = false;
            if (!ok) {
                log.error('Could not roll back the stalled transaction', { message });
            }
        };
        this.#post(
            {
                kind: 'exec',
                sql: 'ROLLBACK',
                scope: undefined,
                lane: 'interactive',
                isBegin: false,
                heldAt: this.#now(),
                resolve: () => settle(true),
                reject: (err) => settle(false, err instanceof Error ? err.message : String(err))
            },
            false
        );
    }

    /** Wakes the gateway when the open transaction's owner would count as stalled. */
    #updateStallTimer() {
        const waiting =
            this.#txOpen &&
            this.#txOwner !== null &&
            !this.#rollingBack &&
            this.#ownerInFlight === 0 &&
            this.#held.length > 0;
        if (!waiting) {
            this.#clearStallTimer();
            return;
        }
        if (this.#stallTimer !== null) {
            return;
        }
        const delay = Math.max(0, this.#ownerActiveAt + this.#stallMs - this.#now());
        this.#stallTimer = setTimeout(() => {
            this.#stallTimer = null;
            this.#pump();
        }, delay);
    }

    #clearStallTimer() {
        if (this.#stallTimer !== null) {
            clearTimeout(this.#stallTimer);
            this.#stallTimer = null;
        }
    }

    #notifyIfIdle() {
        if (this.#held.length === 0 && this.#inFlight === 0 && this.#idleWaiters.length > 0) {
            const waiters = this.#idleWaiters;
            this.#idleWaiters = [];
            for (const resolve of waiters) {
                resolve();
            }
        }
    }
}
