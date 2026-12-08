/**
 * Time-slices the statements upstream code sends through `window.SQLite`, so
 * a loop of database calls cannot hold the event loop for seconds.
 *
 * Behind .NET every `SQLite.*` call crossed an IPC boundary, so an upstream
 * loop that fires one write per friend only queued messages. Behind
 * `node:sqlite` each call runs to completion where it is made, and `await`ing
 * it yields only to other promises, never to timers or sockets. Found by the
 * audit of 2026-12-05: the first friend-log reconciliation of a 2,000-friend
 * account was one 11.8 s stretch of 8,056 statements. During a stretch like
 * that the server answers nothing, and outgoing connections started just
 * before it time out (see `installConnectAttemptTimeout` in globals.js).
 *
 * The rule: a statement runs at once, exactly as before, while the current
 * turn of the event loop has used less than {@link SLICE_BUDGET_MS}. After
 * that, it and every later statement go into one queue in arrival order,
 * which is worked through in slices of the same length with a real yield
 * (`setImmediate`) between them. One queue in arrival order means a read
 * still sees every write made before it. `src/services/sqlite.js`, the only
 * caller, already `await`s each call, as it did with .NET, so a promise in
 * place of a value changes nothing for it.
 *
 * Transactions. A transaction belongs to the call that issued its `BEGIN`.
 * Every method of the `database` facade runs in a call scope of its own
 * (`scopeDatabaseCalls`, an `AsyncLocalStorage` store set with `run`, so it
 * ends when the call does and never marks the code that made the call). Every
 * `BEGIN` upstream lives inside one such method. While the transaction is open:
 *
 * - Its owner's statements run at once, or first if they are queued, whatever the budget: a transaction is never cut in
 *   half by a yield;
 * - Everyone else's statements wait in the queue until it closes. They used to run inside it: a queued `BEGIN` from a
 *   caller that awaits each statement (every upstream transaction does) kept the slice going through the whole backlog,
 *   since its `COMMIT` could not be issued before the slice ended. The backlog then ran as one hold of the event loop,
 *   inside the other caller's transaction, and a `ROLLBACK` discarded writes already reported as done.
 *
 * A second caller's `BEGIN` waits the same way, where it used to fail with
 * "cannot start a transaction within a transaction". The owner's own second
 * `BEGIN` still fails at once.
 *
 * If others are waiting and the owner issues nothing for
 * {@link TRANSACTION_STALL_MS}, the transaction is rolled back and its owner's
 * later statements are rejected (a `ROLLBACK` from it is a no-op), so its
 * `COMMIT` fails and the method reports the error. Letting the others run
 * inside it instead would put their writes at the mercy of a rollback they
 * cannot see. Only a timer at that deadline is armed; nothing polls.
 *
 * A transaction whose owner is not known is treated as before: a slice keeps
 * going while it is open, and statements from any caller run inside it. That
 * is one opened by a statement other than `BEGIN`, a `BEGIN` sent outside the
 * facade, or `database.begin()`/`commit()`: those two are separate calls (over
 * RPC, separate requests) with nothing in between that could own the
 * transaction, and upstream never calls them.
 *
 * Only `window.SQLite` is paced. Server code that holds the shim itself
 * (`handle.sqlite`: the CLI, migrations, the lock, the cookie jar) keeps its
 * synchronous calls.
 *
 * Queued statements would be lost if the process exited with a backlog, so
 * `serve`, `pipeline` and `login` flush the queue before closing the connection
 * (`flushPacedSQLite` in `sqlite.js`).
 *
 * One consequence to know about: upstream methods that fire a write without
 * awaiting it (`addNotificationToDatabase`, `addFriendLogHistory`) can now land
 * a turn or two later, where they used to run before the method returned. Reads
 * through `window.SQLite` keep their order, but a reader that bypasses the
 * queue (`handle.sqlite`) sees the old state in that same turn.
 */

// The real timer and clock, not the globals: a test that fakes timers must
// not stop the database from answering.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setImmediate, setTimeout } from 'node:timers';

import { log } from '../log.js';

const realNow = performance.now.bind(performance);

/** How long one turn of the event loop may spend on queued statements. */
export const SLICE_BUDGET_MS = 50;

/** How long an open transaction's owner may issue nothing, while others wait, before it is rolled back. */
export const TRANSACTION_STALL_MS = 5000;

const BEGIN = /^\s*BEGIN\b/i;
const ROLLBACK = /^\s*ROLLBACK\s*;?\s*$/i;

/**
 * The current `database` call scope: an object per top-level facade call,
 * shared by facade calls made inside it. Undefined outside the facade.
 *
 * @type {AsyncLocalStorage<object | undefined>}
 */
const callScope = new AsyncLocalStorage();

/**
 * Runs `fn` as a caller of its own, whatever the calling context inherited.
 * The tests use it to play several callers.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function runAsSeparateCaller(fn) {
    return callScope.run({}, fn);
}

/**
 * Gives every method of the `database` facade a call scope, which is what owns
 * a transaction the method begins. A call made inside another facade call
 * shares its scope. `begin`/`commit` run with none: see the module comment.
 *
 * @param {Record<string, unknown>} database
 */
export function scopeDatabaseCalls(database) {
    for (const [name, method] of Object.entries(database)) {
        if (typeof method !== 'function') {
            continue;
        }
        const unowned = name === 'begin' || name === 'commit';
        database[name] = function scopedDatabaseCall(...args) {
            const scope = unowned ? undefined : (callScope.getStore() ?? {});
            return callScope.run(scope, () => method.apply(this, args));
        };
    }
}

export class PacedSQLite {
    /** @type {import('./sqlite.js').SQLiteShim} */
    #target;
    #budgetMs;
    #stallMs;
    #now;
    /** @type {{ start: number } | null} the current turn's slice */
    #slice = null;
    /**
     * @type {{
     *     method: string;
     *     sql: string;
     *     args: unknown;
     *     owner: object | undefined;
     *     resolve: (value: unknown) => void;
     *     reject: (err: unknown) => void;
     * }[]}
     */
    #queue = [];
    #drainScheduled = false;
    /** @type {ReturnType<typeof setTimeout> | null} fires when the open transaction's owner would count as stalled */
    #stallTimer = null;
    /** @type {object | null} the open transaction's owner; null when none is open or its owner is not known */
    #txOwner = null;
    /** When the open transaction's owner last ran a statement. */
    #txActiveAt = 0;
    /** @type {WeakSet<object>} owners whose transaction was rolled back for stalling */
    #expired = new WeakSet();

    /**
     * @param {import('./sqlite.js').SQLiteShim} target
     * @param {{ budgetMs?: number; stallMs?: number; now?: () => number }} [options]
     */
    constructor(target, { budgetMs = SLICE_BUDGET_MS, stallMs = TRANSACTION_STALL_MS, now = realNow } = {}) {
        this.#target = target;
        this.#budgetMs = budgetMs;
        this.#stallMs = stallMs;
        this.#now = now;
    }

    /** The unpaced shim. */
    get target() {
        return this.#target;
    }

    /** Statements waiting for a slice. */
    get pending() {
        return this.#queue.length;
    }

    /**
     * Runs everything queued right now, ignoring the slice budget and any open
     * transaction, and empties the queue. For shutdown: the queue would
     * otherwise be lost with the connection. Rejections still reach whoever
     * was awaiting the statement.
     */
    flush() {
        this.#drainScheduled = false;
        this.#clearStallTimer();
        while (this.#queue.length > 0) {
            this.#settle(this.#queue.shift());
        }
    }

    Execute(sql, args = null) {
        return this.#call('Execute', sql, args);
    }

    ExecuteJson(sql, args = null) {
        return this.#call('ExecuteJson', sql, args);
    }

    ExecuteNonQuery(sql, args = null) {
        return this.#call('ExecuteNonQuery', sql, args);
    }

    ExecuteInsert(sql, args = null) {
        return this.#call('ExecuteInsert', sql, args);
    }

    #call(method, sql, args) {
        const owner = callScope.getStore();
        if (owner !== undefined && this.#expired.has(owner)) {
            if (typeof sql === 'string' && ROLLBACK.test(sql)) {
                return 0;
            }
            throw new Error(
                'The transaction this statement belongs to was rolled back: it stalled while other statements waited'
            );
        }
        const open = this.#target.inTransaction;
        if (open && this.#txOwner !== null) {
            if (owner === this.#txOwner) {
                return this.#run(method, sql, args, owner);
            }
        } else if (this.#queue.length === 0 && (open || this.#withinBudget())) {
            return this.#run(method, sql, args, owner);
        }
        return new Promise((resolve, reject) => {
            this.#queue.push({ method, sql, args, owner, resolve, reject });
            this.#scheduleDrain();
        });
    }

    /** Runs one statement on the shim and keeps track of whose transaction is open. */
    #run(method, sql, args, owner) {
        const wasOpen = this.#target.inTransaction;
        try {
            return this.#target[method](sql, args);
        } finally {
            const isOpen = this.#target.inTransaction;
            if (!isOpen) {
                const waiting = this.#txOwner !== null && this.#queue.length > 0;
                this.#txOwner = null;
                this.#clearStallTimer();
                if (waiting) {
                    // Closed: the statements that waited for it can run.
                    this.#scheduleDrain();
                }
            } else if (!wasOpen) {
                // Only a BEGIN names its owner; anything else opened it on nobody's behalf.
                this.#txOwner = typeof sql === 'string' && BEGIN.test(sql) ? (owner ?? null) : null;
                this.#txActiveAt = this.#now();
            } else if (owner !== undefined && owner === this.#txOwner) {
                this.#txActiveAt = this.#now();
            }
        }
    }

    /** Runs a queued statement and settles its promise. */
    #settle(item) {
        try {
            item.resolve(this.#run(item.method, item.sql, item.args, item.owner));
        } catch (err) {
            item.reject(err);
        }
    }

    /** Starts this turn's slice if there is none, and says whether it has time left. */
    #withinBudget() {
        if (this.#slice === null) {
            this.#startSlice();
            return true;
        }
        return this.#now() - this.#slice.start < this.#budgetMs;
    }

    #startSlice() {
        const slice = { start: this.#now() };
        this.#slice = slice;
        // Ends with the turn. Only this turn's slice: an older reset must not
        // clear a newer one.
        setImmediate(() => {
            if (this.#slice === slice) {
                this.#slice = null;
            }
        });
    }

    #scheduleDrain() {
        if (!this.#drainScheduled) {
            this.#drainScheduled = true;
            setImmediate(() => this.#drain());
        }
    }

    /** Wakes the queue when the open transaction's owner would count as stalled. Closing it wakes the queue sooner. */
    #armStallTimer() {
        if (this.#stallTimer !== null) {
            return;
        }
        const delay = Math.max(0, this.#txActiveAt + this.#stallMs - this.#now());
        this.#stallTimer = setTimeout(() => {
            this.#stallTimer = null;
            this.#drain();
        }, delay);
    }

    #clearStallTimer() {
        if (this.#stallTimer !== null) {
            clearTimeout(this.#stallTimer);
            this.#stallTimer = null;
        }
    }

    /**
     * Which queued statement may run next: the first one, or, while a
     * transaction with a known owner is open, that owner's first. Rolls the
     * transaction back if its owner has stalled.
     *
     * @returns {number} Its index; -1 while the queue has to wait for the owner
     */
    #nextIndex() {
        if (this.#txOwner === null || !this.#target.inTransaction) {
            return 0;
        }
        const index = this.#queue.findIndex((item) => item.owner === this.#txOwner);
        if (index !== -1) {
            return index;
        }
        if (this.#now() - this.#txActiveAt < this.#stallMs) {
            return -1;
        }
        log.error(
            `A database transaction stayed open for ${this.#stallMs} ms with no statement from the call that began ` +
                `it while ${this.#queue.length} other statement(s) waited. Rolled it back; that call will fail.`
        );
        this.#expired.add(this.#txOwner);
        this.#txOwner = null;
        try {
            this.#target.ExecuteNonQuery('ROLLBACK');
        } catch (err) {
            log.error('Could not roll back the stalled transaction', {
                message: err instanceof Error ? err.message : String(err)
            });
        }
        return 0;
    }

    #drain() {
        this.#drainScheduled = false;
        if (this.#queue.length === 0) {
            return;
        }
        this.#startSlice();
        let ran = false;
        while (this.#queue.length > 0) {
            const index = this.#nextIndex();
            if (index === -1) {
                // Woken again when the transaction closes, or at the stall deadline.
                this.#armStallTimer();
                return;
            }
            // At least one statement per slice, however slow the last one was,
            // and no yield while a transaction is open.
            if (ran && !this.#target.inTransaction && this.#now() - this.#slice.start >= this.#budgetMs) {
                break;
            }
            this.#settle(this.#queue.splice(index, 1)[0]);
            ran = true;
        }
        if (this.#queue.length > 0) {
            this.#scheduleDrain();
        }
    }
}
