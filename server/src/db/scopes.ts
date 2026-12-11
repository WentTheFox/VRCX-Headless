/**
 * Which piece of work a statement belongs to, and how urgent it is.
 *
 * **Call scope.** Every method of the `database` facade runs in a call scope
 * of its own (`scopeDatabaseCalls`, an `AsyncLocalStorage` store set with
 * `run`, so it ends when the call does and never marks the code that made the
 * call). A facade call made inside another shares its scope. A transaction
 * belongs to the scope that issued its `BEGIN`. When the call that created a
 * scope settles, the scope is closed: a statement that still carries it (from
 * a timer or a promise the call left behind) is treated as a separate caller.
 *
 * **Lane.** Kept in a store of its own, so that interactive work (a pipeline
 * frame, a client request) can be served before background work without
 * sharing one call scope: if every frame shared a scope, frames would own
 * each other's transactions. Work outside any lane is background.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type Lane = 'interactive' | 'background';

let nextScopeId = 1;

export class Scope {
    readonly id: number = nextScopeId++;
    /** The lane the scope was opened in */
    readonly lane: Lane;
    /** Set once the work it stands for has settled */
    closed = false;
    /**
     * The statements issued while the scope was open that have not settled
     * yet, each resolving to its error or null: never rejecting, so a
     * statement whose caller dropped its promise is still accounted for. A
     * statement leaves the set when it settles, so a scope that lives long
     * (a backfill's batch loop) does not keep every one it ever issued.
     */
    readonly statements: Set<Promise<unknown>> = new Set();
    /** How many statements the scope has tracked, settled or not */
    tracked = 0;
    /** The first failure, in the order the statements were issued */
    #firstError: { order: number; err: unknown } | null = null;

    constructor(lane: Lane = currentLane()) {
        this.lane = lane;
    }

    /** The first tracked statement to fail, in issue order, or null. */
    get firstError(): unknown {
        return this.#firstError?.err ?? null;
    }

    /** Tracks one statement's outcome: its error, or null. */
    track(outcome: Promise<unknown>) {
        const order = this.tracked++;
        const entry = outcome.then((err) => {
            this.statements.delete(entry);
            if (err !== null && (this.#firstError === null || order < this.#firstError.order)) {
                this.#firstError = { order, err };
            }
            return err;
        });
        this.statements.add(entry);
    }
}

/**
 * Counts a statement as part of the current scope's work, if a scope is open.
 * The gateway calls this for every statement it is given; a direct connection
 * runs each statement where it is made, so it tracks nothing.
 *
 * @param outcome The statement's result: a value, or a promise of one
 * @returns `outcome`, unchanged
 */
export function trackStatement<T>(outcome: T): T {
    const scope = callScope.getStore();
    if (scope === undefined || scope.closed) {
        return outcome;
    }
    if (outcome !== null && typeof (outcome as PromiseLike<unknown>)?.then === 'function') {
        scope.track(
            Promise.resolve(outcome).then(
                () => null,
                (err) => err ?? new Error('A statement failed')
            )
        );
    }
    return outcome;
}

/**
 * Resolves once every statement `scope` issued has settled, those issued while
 * it waits included: a chain the call left behind that awaits one statement and
 * then issues another adds it after the wait began. It waits until a turn of
 * the event loop passes with nothing outstanding, so every continuation queued
 * by a statement that settled has run. A statement issued later still (from a
 * timer) is not waited for.
 *
 * @returns The first of them to fail (in the order they were issued), or null
 */
export async function settled(scope: Scope): Promise<unknown> {
    for (;;) {
        while (scope.statements.size > 0) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- each wait can add statements to the next
            await Promise.all(scope.statements);
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one turn with nothing outstanding ends the wait
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (scope.statements.size === 0) {
            return scope.firstError;
        }
    }
}

/** Runs `fn`, and everything it starts, in `scope`, leaving any scope the caller was in. */
export function runInScope<T>(scope: Scope, fn: () => T): T {
    return callScope.exit(() => laneStore.run(scope.lane, () => callScope.run(scope, fn)));
}

/** The current `database` call scope; undefined outside the facade. */
export const callScope: AsyncLocalStorage<Scope | undefined> = new AsyncLocalStorage();

/** The current lane; undefined means background. */
export const laneStore: AsyncLocalStorage<Lane> = new AsyncLocalStorage();

export function currentLane(): Lane {
    return laneStore.getStore() ?? 'background';
}

/** Runs `fn`, and everything it starts, in `lane`. The call scope is untouched. */
export function runInLane<T>(lane: Lane, fn: () => T): T {
    return laneStore.run(lane, fn);
}

/**
 * Runs `fn` as a caller of its own, whatever the calling context inherited:
 * it leaves the current call scope and opens a fresh one, in `lane`. For work
 * started inside a facade call that must not count as part of it (a backfill
 * after `initUserTables`); the tests also use it to play several callers.
 */
export function runAsSeparateCaller<T>(fn: () => T, { lane = 'background' }: { lane?: Lane } = {}): T {
    return runInScope(new Scope(lane), fn);
}

function closeWhenSettled(scope: Scope, result: unknown) {
    if (result !== null && typeof (result as PromiseLike<unknown>)?.then === 'function') {
        (result as PromiseLike<unknown>).then(
            () => {
                scope.closed = true;
            },
            () => {
                scope.closed = true;
            }
        );
    } else {
        scope.closed = true;
    }
}

/**
 * Gives every method of the `database` facade a call scope, which is what owns
 * a transaction the method begins. A call made inside another facade call
 * shares its scope. `begin`/`commit` run with none: they are separate calls
 * (over RPC, separate requests) with nothing in between that could own the
 * transaction, and upstream never calls them. The gateway refuses a `BEGIN`
 * with no scope (`gateway.ts`, "Unknown owner"), so on the worker `begin` fails.
 */
export function scopeDatabaseCalls(database: Record<string, unknown>) {
    for (const [name, method] of Object.entries(database)) {
        if (typeof method !== 'function') {
            continue;
        }
        const unowned = name === 'begin' || name === 'commit';
        database[name] = function scopedDatabaseCall(...args) {
            if (unowned) {
                return callScope.run(undefined, () => method.apply(this, args));
            }
            const outer = callScope.getStore();
            const scope = outer !== undefined && !outer.closed ? outer : new Scope();
            if (scope === outer) {
                return callScope.run(scope, () => method.apply(this, args));
            }
            let result: unknown;
            try {
                result = callScope.run(scope, () => method.apply(this, args));
            } finally {
                closeWhenSettled(scope, result);
            }
            return result;
        };
    }
}
