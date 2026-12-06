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
 * Transactions are never split: while one is open, statements run at once
 * and a slice keeps going until it closes. Yielding inside one would let
 * another caller's statements land in it, or fail with "cannot start a
 * transaction within a transaction".
 *
 * Only `window.SQLite` is paced. Server code that holds the shim itself
 * (`handle.sqlite`: the CLI, migrations, the lock, the cookie jar) keeps its
 * synchronous calls.
 */

// The real timer and clock, not the globals: a test that fakes timers must
// not stop the database from answering.
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers';

const realNow = performance.now.bind(performance);

/** How long one turn of the event loop may spend on queued statements. */
export const SLICE_BUDGET_MS = 50;

export class PacedSQLite {
    /** @type {import('./sqlite.js').SQLiteShim} */
    #target;
    #budgetMs;
    #now;
    /** @type {{ start: number } | null} the current turn's slice */
    #slice = null;
    /** @type {{ method: string, sql: string, args: unknown, resolve: (value: unknown) => void, reject: (err: unknown) => void }[]} */
    #queue = [];
    #drainScheduled = false;

    /**
     * @param {import('./sqlite.js').SQLiteShim} target
     * @param {{ budgetMs?: number, now?: () => number }} [options]
     */
    constructor(target, { budgetMs = SLICE_BUDGET_MS, now = realNow } = {}) {
        this.#target = target;
        this.#budgetMs = budgetMs;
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
        if (this.#queue.length === 0 && (this.#target.inTransaction || this.#withinBudget())) {
            return this.#target[method](sql, args);
        }
        return new Promise((resolve, reject) => {
            this.#queue.push({ method, sql, args, resolve, reject });
            this.#scheduleDrain();
        });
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

    #drain() {
        this.#drainScheduled = false;
        if (this.#queue.length === 0) {
            return;
        }
        this.#startSlice();
        // At least one statement per slice, however slow the last one was.
        do {
            const item = this.#queue.shift();
            try {
                item.resolve(this.#target[item.method](item.sql, item.args));
            } catch (err) {
                item.reject(err);
            }
        } while (
            this.#queue.length > 0 &&
            (this.#target.inTransaction || this.#now() - this.#slice.start < this.#budgetMs)
        );
        if (this.#queue.length > 0) {
            this.#scheduleDrain();
        }
    }
}
