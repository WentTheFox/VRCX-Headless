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
 * - **Unknown owner.** A transaction opened by a statement other than `BEGIN` (a `SAVEPOINT` outside one) has no known
 *   owner. It is noticed from the worker's reply, and statements from any caller run inside it, as they always have. A
 *   `BEGIN` with no live call scope is refused: its statements could not be told from anyone else's, so every caller's
 *   writes would run inside it, its `ROLLBACK` would undo writes already reported stored, and the stall rule could not
 *   end it. Every `BEGIN` the server issues runs in a scope (upstream's through `scopeDatabaseCalls`, the fork's in
 *   `runInScope`), so one without is a bug, and fails where it is made.
 * - **Never wait on yourself.** The owner of an open transaction must not await a statement made under another scope
 *   (`runInTransaction` with a new scope, `runAsSeparateCaller`, a cookie save): it waits for the owner's transaction
 *   to close, which waits for it, until the stall rule rolls the owner back. `runInTransaction` called by the owner
 *   logs a warning naming the call.
 * - **Stalls.** If others are waiting and the owner sends nothing for `stallMs` after the worker answered its last
 *   statement, the transaction is rolled back and the owner's later statements are rejected (its `ROLLBACK` is a
 *   no-op), so its `COMMIT` fails and the method reports the error. An owner statement still running counts as
 *   activity: with a worker one statement can take longer than the limit.
 * - **Priority.** With no transaction open, interactive work (`runInLane('interactive')`: pipeline frames, client
 *   requests) is posted before background work. Within one scope statements keep the order they were issued in; across
 *   scopes they may interleave.
 * - **Closed scopes.** A statement that carries a scope whose call has settled is a separate caller: it owns nothing and
 *   no transaction waits for it.
 * - **Shutdown.** After `stopAccepting()`, new statements are refused with a {@link ShutdownError}, except those of the
 *   open transaction's owner, so a transaction under way can still finish. `drain()` waits for what is held and in
 *   flight until a deadline, then fails what is still held and rolls back an open transaction. Once the database is
 *   fenced nothing waits: what is held fails at once.
 * - **Maintenance.** `VACUUM`, `optimize` and checkpoints are ordinary statements to the worker, under the same rules:
 *   they wait for another caller's open transaction like anything else.
 *
 * **One transaction per call** (`runInTransaction`). A client's user write runs in a `BEGIN IMMEDIATE` the gateway
 * opens for its scope, which then owns it like any transaction (the stall rule included); it commits once every
 * statement the call issued has settled without error, and rolls back otherwise. Inside it, the scope's own `BEGIN`,
 * `COMMIT` and `ROLLBACK` become a savepoint (`savepoint.ts`), so upstream's three self-managed transactions commit
 * with the call's. The rules that keep the caller's error its own:
 *
 * - **One savepoint at a time.** A `BEGIN` while the call has a savepoint open fails with SQLite's own "cannot start a
 *   transaction within a transaction", as it would without the outer transaction. Two of those methods run concurrently
 *   in one call would otherwise share the savepoint stack, and one's `COMMIT` would release the other's savepoint. The
 *   savepoint is claimed before the `SAVEPOINT` is sent, so a `BEGIN` issued in the same turn is refused too.
 * - **Never end the outer transaction for upstream.** A `COMMIT` or `ROLLBACK` with no savepoint open fails with SQLite's
 *   "no transaction is active" text, and the outer transaction stays open.
 * - **An error that ends the transaction** (`SQLITE_FULL`, `IOERR`, `NOMEM`, a trigger's `RAISE(ROLLBACK)`): upstream's
 *   `ROLLBACK` then sends nothing and resolves, so upstream rethrows the real error, not "no such savepoint". The
 *   call's later statements fail with that error's text, and those already posted are refused by the worker rather than
 *   run outside any transaction. If `ROLLBACK TO` itself fails, the call reports the error that led to it.
 */
import { clearTimeout, setTimeout } from 'node:timers';

import { log } from '../log.ts';
import { normaliseArgs, type BindValue, type SQLiteArgs, type StatementMethod } from './driver.ts';
import { FENCE_MESSAGE, isFenced } from './fence.ts';
import { GatewayStats, type GatewayFigures } from './gateway-stats.ts';
import {
    NESTED_BEGIN_MESSAGE,
    rewriteForSavepoint,
    STRAY_COMMIT_MESSAGE,
    STRAY_ROLLBACK_MESSAGE,
    transactionStatement,
    type TransactionStatement
} from './savepoint.ts';
import { callScope, currentLane, runInScope, settled, trackStatement, type Lane, type Scope } from './scopes.ts';
import { TRANSACTION_ENDED_CODE, type CheckpointMode, type WriterReply } from './worker-protocol.ts';
import { replyError, type WriterCall, type WriterClient } from './writer-client.ts';
import { asText } from '../../../shared/protocol/text.ts';

/** How long an open transaction's owner may send nothing, while others wait, before it is rolled back. */
export const TRANSACTION_STALL_MS = 5000;

/** Statements posted to the worker at once. */
export const MAX_IN_FLIGHT = 4;

/** How long shutdown waits for held and in-flight statements before failing them. */
export const DRAIN_DEADLINE_MS = 5000;

const BEGIN = /^\s*BEGIN\b/i;
const ROLLBACK = /^\s*ROLLBACK\s*;?\s*$/i;

export const UNSCOPED_BEGIN_MESSAGE =
    'Refused a BEGIN made outside any call scope: run it in runInScope, so its transaction has an owner';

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
    kind: 'statement' | 'exec' | 'checkpoint';
    method?: StatementMethod;
    sql: string;
    mode?: CheckpointMode;
    busyTimeoutMs?: number;
    args?: Record<string, BindValue>;
    /** Undefined for a caller with no scope, or one whose scope had closed */
    scope: Scope | undefined;
    lane: Lane;
    isBegin: boolean;
    /** A statement of a call in its own transaction: the worker refuses it once that transaction has ended */
    inTransactionOnly?: boolean;
    /** The gateway's own `BEGIN`, `COMMIT` or `ROLLBACK` of a call's transaction, never refused */
    own?: boolean;
    heldAt: number;
    resolve: (value: unknown) => void;
    reject: (err: unknown) => void;
};

/** The transaction `runInTransaction` opened for a call. */
type Outer = {
    /** Upstream's savepoint, while one is open */
    savepoint: string | null;
    /** The last error of a statement run while the savepoint was open */
    savepointError: Error | null;
    /** The error that ended the transaction under the call */
    ended: Error | null;
    /**
     * `committing` once the gateway sends its `COMMIT`; `failed` once the call
     * failed, after which the scope's statements are refused until it closes,
     * since none of them would run inside the transaction
     */
    state: 'open' | 'committing' | 'failed';
    /** Why the call failed */
    failure: Error | null;
    /** Run once the `COMMIT` is answered, in order; dropped if the transaction rolls back */
    afterCommit: (() => void)[];
};

let nextSavepoint = 1;

/** A callback's failure is logged, never the caller's: what it announces is already stored. */
function runCommitted(fn: () => void) {
    try {
        fn();
    } catch (err) {
        log.error('A callback run after a commit failed', {
            message: err instanceof Error ? err.message : String(err)
        });
    }
}

/** A new error with `err`'s text and driver codes, so each failed statement has an error of its own. */
function sameError(err: Error): Error {
    const copy = new Error(err.message) as Error & { code?: unknown; errcode?: unknown };
    const { code, errcode } = err as Error & { code?: unknown; errcode?: unknown };
    if (code !== undefined) {
        copy.code = code;
    }
    if (errcode !== undefined) {
        copy.errcode = errcode;
    }
    return copy;
}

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
    /** Calls running in a transaction of their own */
    #outer: WeakMap<Scope, Outer> = new WeakMap();
    #stallTimer: ReturnType<typeof setTimeout> | null = null;
    #accepting = true;
    /** Set once the writer has closed or died: nothing can be posted again */
    #dead: Error | null = null;
    #idleWaiters: (() => void)[] = [];
    /** Waiting for nothing held, nothing in flight and no transaction open */
    #quietWaiters: (() => void)[] = [];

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

    /** SQL the server runs for itself (a pragma), under the same rules as any statement. */
    async exec(sql: string): Promise<void> {
        await this.#submit('exec', undefined, sql, undefined);
    }

    /**
     * Checkpoints the write-ahead log.
     *
     * @param [options] `busyTimeoutMs`: how long to wait for other connections in the way, instead of the usual 5 s
     * @returns `busy` is true when it could not finish
     */
    async checkpoint(
        mode: CheckpointMode,
        { busyTimeoutMs }: { busyTimeoutMs?: number } = {}
    ): Promise<{ busy: boolean; log: number; checkpointed: number }> {
        const [busy, walFrames, checkpointed] = (await this.#submit(
            'checkpoint',
            undefined,
            `wal_checkpoint(${mode})`,
            null,
            { mode, busyTimeoutMs }
        )) as number[];
        return { busy: busy !== 0, log: walFrames, checkpointed };
    }

    /**
     * Runs `fn` in `scope`, inside a `BEGIN IMMEDIATE` the scope owns: committed
     * once `fn` has resolved and every statement the scope issued has settled
     * without error, rolled back otherwise. `fn`'s own `BEGIN`, `COMMIT` and
     * `ROLLBACK` become a savepoint (see the rules above).
     *
     * `beforeCommit` adds rows of the caller's own to the same transaction,
     * such as the record of the request that made the write: it runs with
     * `fn`'s result once `fn`'s statements have settled, and if it or one of
     * its statements fails, the whole transaction rolls back.
     *
     * @throws The error `fn` or one of its statements failed with; a failed
     *   `BEGIN IMMEDIATE` (`database is locked`) before `fn` runs at all
     */
    runInTransaction<T>(
        scope: Scope,
        fn: () => T | Promise<T>,
        { beforeCommit }: { beforeCommit?: (result: T) => unknown } = {}
    ): Promise<T> {
        const caller = this.#liveScope();
        if (caller !== scope && this.#ownsTransaction(caller)) {
            log.warn(
                'A transaction owner started a transaction of another scope: awaiting it waits until the owner stalls',
                { stack: new Error().stack }
            );
        }
        return runInScope(scope, async () => {
            await this.#hold('statement', 'ExecuteNonQuery', 'BEGIN IMMEDIATE', null, {}, true);
            const outer: Outer = {
                savepoint: null,
                savepointError: null,
                ended: null,
                state: 'open',
                failure: null,
                afterCommit: []
            };
            this.#outer.set(scope, outer);
            try {
                const result = await fn();
                const failed = await settled(scope);
                if (failed !== null) {
                    throw failed;
                }
                if (outer.ended !== null) {
                    throw outer.ended;
                }
                if (beforeCommit !== undefined) {
                    await beforeCommit(result);
                    const failedBeforeCommit = await settled(scope);
                    if (failedBeforeCommit !== null) {
                        throw failedBeforeCommit;
                    }
                    if (outer.ended !== null) {
                        throw outer.ended;
                    }
                }
                outer.state = 'committing';
                await this.#hold('statement', 'ExecuteNonQuery', 'COMMIT', null, {}, true);
                this.#outer.delete(scope);
                for (const callback of outer.afterCommit.splice(0)) {
                    runCommitted(callback);
                }
                return result;
            } catch (err) {
                // Nothing it wrote was stored, so nothing may be announced.
                outer.afterCommit.length = 0;
                // From here the scope's statements are refused: a method still running (one of a
                // `Promise.all`) would otherwise write outside any transaction.
                outer.state = 'failed';
                outer.failure = err instanceof Error ? err : new Error(String(err));
                // Not after an error that ended it, nor once the stall rule rolled it back.
                if (outer.ended === null && this.#ownsTransaction(scope)) {
                    await this.#hold('statement', 'ExecuteNonQuery', 'ROLLBACK', null, {}, true).catch((rollbackErr) =>
                        log.warn('Could not roll back a failed write', {
                            message: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
                        })
                    );
                }
                throw err;
            }
        });
    }

    /**
     * Runs `fn` once what the current call scope has written is committed, and
     * never if it is not. Inside a call's own transaction (`runInTransaction`)
     * `fn` waits for the reply to its `COMMIT` and is dropped on any rollback:
     * an error in the call, a failed `beforeCommit` or `COMMIT`, or the stall
     * rule. A savepoint's `ROLLBACK TO` leaves it queued, since the call goes
     * on. Outside one, `fn` runs once the statements the scope has issued so
     * far have settled, and is dropped if one of them failed.
     */
    afterCommit(fn: () => void): void {
        const scope = callScope.getStore();
        if (scope === undefined) {
            runCommitted(fn);
            return;
        }
        const outer = this.#outer.get(scope);
        if (outer !== undefined) {
            if (outer.state !== 'failed') {
                outer.afterCommit.push(fn);
            }
            return;
        }
        // Not `scope.statements` alone: a statement leaves it once settled, failed or not.
        void settled(scope).then((failed) => {
            if (failed === null) {
                runCommitted(fn);
            }
        });
    }

    /** Whether the current call scope runs in a transaction of its own (`runInTransaction`) that has not failed. */
    get inCallTransaction(): boolean {
        const scope = callScope.getStore();
        return scope !== undefined && this.#outer.get(scope)?.state === 'open';
    }

    /** Whether a transaction is open, as of the worker's latest reply. */
    get inTransaction() {
        return this.#txOpen;
    }

    /** False once `stopAccepting()` has been called. */
    get accepting() {
        return this.#accepting;
    }

    /**
     * Refuses every new statement from now on with a {@link ShutdownError},
     * except the open transaction's owner's. Those already held still run.
     */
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

    /**
     * Waits for what is held and in flight, at most `deadlineMs`. Past it,
     * what is still held fails with a {@link ShutdownError} and an open
     * transaction is rolled back; a statement already with the worker cannot
     * be taken back, so closing the worker deals with it (terminating the
     * worker still waits for a statement SQLite is running to return). Waits
     * for an open transaction to close too, since its owner may have more to
     * send. Once the database is fenced nothing may run, so what is held
     * fails at once.
     *
     * @returns Whether everything finished in time
     */
    async drain({ deadlineMs = DRAIN_DEADLINE_MS }: { deadlineMs?: number } = {}): Promise<boolean> {
        if (isFenced()) {
            this.#failHeld(new Error(FENCE_MESSAGE));
            return false;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), deadlineMs);
        });
        // Not just idle: an open transaction's owner may still have statements to send.
        const finished = await Promise.race([this.#quiet().then(() => true), timedOut]);
        clearTimeout(timer);
        if (finished) {
            return true;
        }
        const held = this.#held.length;
        this.#failHeld(new ShutdownError('The database shut down before this statement could run'));
        log.warn(`The database did not finish within ${deadlineMs} ms of shutdown`, {
            failed: held,
            inFlight: this.#inFlight,
            transactionOpen: this.#txOpen
        });
        if (this.#txOpen && this.#dead === null) {
            // Posted behind what is in flight: the worker runs it next, before closing.
            this.#post(
                {
                    kind: 'exec',
                    sql: 'ROLLBACK',
                    scope: undefined,
                    lane: 'interactive',
                    isBegin: false,
                    heldAt: this.#now(),
                    resolve: () => {},
                    reject: () => {}
                },
                false
            );
        }
        return false;
    }

    /**
     * Stops accepting, drains (`drain`), then closes the worker, terminating
     * it if it does not confirm within `closeDeadlineMs`.
     */
    async close({
        deadlineMs = DRAIN_DEADLINE_MS,
        closeDeadlineMs
    }: { deadlineMs?: number; closeDeadlineMs?: number } = {}): Promise<void> {
        this.stopAccepting();
        await this.drain({ deadlineMs });
        this.#clearStallTimer();
        this.#stats.stop();
        await this.#writer.close(closeDeadlineMs);
    }

    /** Holds a statement, counted as part of the caller's scope (`trackStatement`). */
    #submit(
        kind: Held['kind'],
        method: StatementMethod | undefined,
        sql: string,
        args: SQLiteArgs,
        checkpoint: { mode?: CheckpointMode; busyTimeoutMs?: number } = {}
    ): Promise<unknown> {
        if (kind === 'statement') {
            const outer = this.#outerOf(this.#liveScope());
            const statement = outer === undefined ? null : transactionStatement(sql);
            if (statement !== null) {
                return trackStatement(this.#asSavepoint(outer, statement, method));
            }
        }
        return trackStatement(this.#hold(kind, method, sql, args, checkpoint));
    }

    /** The caller's scope, unless it has closed. */
    #liveScope(): Scope | undefined {
        const inherited = callScope.getStore();
        return inherited !== undefined && !inherited.closed ? inherited : undefined;
    }

    /** The transaction `runInTransaction` opened for `scope`, while its statements are still the call's. */
    #outerOf(scope: Scope | undefined): Outer | undefined {
        const outer = scope === undefined ? undefined : this.#outer.get(scope);
        return outer?.state === 'open' ? outer : undefined;
    }

    /** Upstream's `BEGIN`, `COMMIT` or `ROLLBACK` inside a call's own transaction. */
    async #asSavepoint(outer: Outer, statement: TransactionStatement, method: StatementMethod): Promise<unknown> {
        const run = (sql: string) => this.#hold('statement', method, sql, null, {});
        const scope = this.#liveScope();
        if (outer.ended !== null || (scope !== undefined && this.#expired.has(scope))) {
            // The transaction is over: upstream's catch rethrows the error that ended it.
            if (statement === 'rollback') {
                outer.savepoint = null;
                return 0;
            }
            throw outer.ended === null ? new Error(STALLED_MESSAGE) : sameError(outer.ended);
        }
        if (statement === 'begin') {
            if (outer.savepoint !== null) {
                throw new Error(NESTED_BEGIN_MESSAGE);
            }
            // Claimed before the await, so a BEGIN issued in the same turn is refused.
            const name = `upstream_${nextSavepoint++}`;
            outer.savepoint = name;
            outer.savepointError = null;
            try {
                return await run(rewriteForSavepoint('BEGIN', name)[0]);
            } catch (err) {
                outer.savepoint = null;
                throw err;
            }
        }
        const name = outer.savepoint;
        if (name === null) {
            throw new Error(statement === 'commit' ? STRAY_COMMIT_MESSAGE : STRAY_ROLLBACK_MESSAGE);
        }
        if (statement === 'commit') {
            // A RELEASE that fails leaves the savepoint open, for upstream's ROLLBACK.
            const result = await run(rewriteForSavepoint('COMMIT', name)[0]);
            outer.savepoint = null;
            return result;
        }
        const [rollbackTo, release] = rewriteForSavepoint('ROLLBACK', name);
        // Before it is sent: a failing ROLLBACK TO would record its own error.
        const cause = outer.savepointError;
        try {
            await run(rollbackTo);
        } catch (err) {
            outer.savepoint = null;
            throw cause ?? err;
        }
        const result = await run(release);
        outer.savepoint = null;
        return result;
    }

    #hold(
        kind: Held['kind'],
        method: StatementMethod | undefined,
        sql: string,
        args: SQLiteArgs,
        checkpoint: { mode?: CheckpointMode; busyTimeoutMs?: number },
        own = false
    ): Promise<unknown> {
        if (this.#dead !== null) {
            return Promise.reject(this.#dead);
        }
        const scope = this.#liveScope();
        if (!this.#accepting && !this.#ownsTransaction(scope)) {
            return Promise.reject(new ShutdownError());
        }
        if (scope === undefined && kind === 'statement' && BEGIN.test(sql)) {
            return Promise.reject(new Error(UNSCOPED_BEGIN_MESSAGE));
        }
        const refusal = this.#refusal(scope, sql, own);
        if (refusal !== null) {
            return refusal.error === undefined ? Promise.resolve(0) : Promise.reject(refusal.error);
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
                ...checkpoint,
                args: params,
                scope,
                lane: currentLane(),
                isBegin: scope !== undefined && BEGIN.test(sql),
                inTransactionOnly: !own && kind === 'statement' && this.#outerOf(scope) !== undefined,
                own,
                heldAt: this.#now(),
                resolve,
                reject
            });
        });
        this.#pump();
        return promise;
    }

    /**
     * Why a statement of `scope` may not run, if it may not: its transaction
     * was rolled back for stalling, an error ended its call's transaction, or
     * its call failed. The gateway's own statements of a call's transaction
     * (`own`) are refused only for a stall: once that rolled the transaction
     * back, its `COMMIT` must fail with the stall's error, and could otherwise
     * commit a transaction someone else opened since.
     * A `ROLLBACK` is then a no-op (`error` undefined), so upstream rethrows
     * the error that caused it.
     */
    #refusal(scope: Scope | undefined, sql: string, own = false): { error?: Error } | null {
        if (scope === undefined) {
            return null;
        }
        const outer = own ? undefined : this.#outer.get(scope);
        const cause = outer?.ended ?? (outer?.state === 'failed' ? outer.failure : null);
        if (!this.#expired.has(scope) && cause === null) {
            return null;
        }
        if (ROLLBACK.test(sql)) {
            return {};
        }
        return { error: cause === null ? new Error(STALLED_MESSAGE) : sameError(cause) };
    }

    /** Whether `scope` began the open transaction, or a `BEGIN` still with the worker. */
    #ownsTransaction(scope: Scope | undefined) {
        if (scope === undefined) {
            return false;
        }
        return (this.#txOpen && scope === this.#txOwner) || scope === this.#beginInFlight?.scope;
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
            const refusal = this.#refusal(item.scope, item.sql, item.own === true);
            if (refusal !== null) {
                // Its transaction was rolled back or ended while it waited.
                this.#take(index);
                if (refusal.error === undefined) {
                    item.resolve(0);
                } else {
                    item.reject(refusal.error);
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
                : item.kind === 'checkpoint'
                  ? { kind: 'checkpoint', mode: item.mode, busyTimeoutMs: item.busyTimeoutMs }
                  : {
                        kind: 'statement',
                        method: item.method,
                        sql: item.sql,
                        args: item.args,
                        ...(item.inTransactionOnly === true ? { inTransactionOnly: true } : {})
                    };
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
        const outer = this.#outerOf(item.scope);
        if (outer !== undefined && wasOpen && !reply.inTransaction && outer.ended === null) {
            outer.ended =
                reply.ok === false ? replyError(reply) : new Error('The transaction ended before the write finished');
        }
        if (reply.ok === false) {
            const known = item.scope === undefined ? undefined : this.#outer.get(item.scope);
            const cause = known?.ended ?? known?.failure ?? null;
            const err = reply.code === TRANSACTION_ENDED_CODE && cause !== null ? sameError(cause) : replyError(reply);
            if (outer !== undefined && outer.savepoint !== null) {
                outer.savepointError = err;
            }
            item.reject(err);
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
        this.#die(err instanceof Error ? err : new Error(asText(err)));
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
        this.#failHeld(this.#dead);
    }

    /** Rejects every statement not yet posted. */
    #failHeld(err: Error) {
        this.#beginWaiting = null;
        const held = this.#held;
        this.#held = [];
        for (const item of held) {
            item.reject(err);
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
                reject: (err) => settle(false, err instanceof Error ? err.message : asText(err))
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

    #quiet(): Promise<void> {
        if (this.#isQuiet()) {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.#quietWaiters.push(resolve));
    }

    #isQuiet() {
        return this.#held.length === 0 && this.#inFlight === 0 && (!this.#txOpen || this.#dead !== null);
    }

    #notifyIfIdle() {
        if (this.#held.length === 0 && this.#inFlight === 0 && this.#idleWaiters.length > 0) {
            const waiters = this.#idleWaiters;
            this.#idleWaiters = [];
            for (const resolve of waiters) {
                resolve();
            }
        }
        if (this.#quietWaiters.length > 0 && this.#isQuiet()) {
            const waiters = this.#quietWaiters;
            this.#quietWaiters = [];
            for (const resolve of waiters) {
                resolve();
            }
        }
    }
}
