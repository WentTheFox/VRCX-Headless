/**
 * Call scopes and lanes: which piece of work a statement belongs to, and
 * whether it is interactive.
 */
import { describe, expect, it } from 'vitest';

import {
    callScope,
    currentLane,
    runAsSeparateCaller,
    runInLane,
    runInScope,
    Scope,
    scopeDatabaseCalls,
    settled,
    trackStatement
} from '../../src/db/scopes.ts';

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe('runAsSeparateCaller', () => {
    it('leaves the scope it was called from and opens a fresh one', () => {
        const outer = new Scope();
        callScope.run(outer, () => {
            runAsSeparateCaller(() => {
                const inner = callScope.getStore();
                expect(inner).toBeInstanceOf(Scope);
                expect(inner).not.toBe(outer);
            });
            expect(callScope.getStore()).toBe(outer);
        });
    });

    it('runs in the background lane unless told otherwise', () => {
        runInLane('interactive', () => {
            runAsSeparateCaller(() => expect(currentLane()).toBe('background'));
            runAsSeparateCaller(() => expect(currentLane()).toBe('interactive'), { lane: 'interactive' });
            runAsSeparateCaller(() => expect(callScope.getStore().lane).toBe('interactive'), { lane: 'interactive' });
        });
    });
});

describe('lanes', () => {
    it('are background outside any lane', () => {
        expect(currentLane()).toBe('background');
    });

    it('are independent of the call scope', async () => {
        const scope = new Scope();
        await callScope.run(scope, () =>
            runInLane('interactive', async () => {
                await nextTurn();
                expect(currentLane()).toBe('interactive');
                expect(callScope.getStore()).toBe(scope);
            })
        );
        await runInLane('interactive', () =>
            runAsSeparateCaller(async () => {
                // A new caller in the background lane, inside interactive work.
                expect(currentLane()).toBe('background');
            })
        );
    });

    it('give each scope the lane it was opened in', () => {
        expect(new Scope().lane).toBe('background');
        expect(runInLane('interactive', () => new Scope().lane)).toBe('interactive');
    });
});

describe('scopeDatabaseCalls', () => {
    function facade() {
        const seen: Record<string, Scope | undefined> = {};
        const database = {
            async outer() {
                seen.outer = callScope.getStore();
                await nextTurn();
                await database.inner();
            },
            async inner() {
                seen.inner = callScope.getStore();
            },
            begin() {
                seen.begin = callScope.getStore();
            },
            commit() {
                seen.commit = callScope.getStore();
            },
            sync() {
                return callScope.getStore();
            },
            throws() {
                seen.throws = callScope.getStore();
                throw new Error('sync failure');
            },
            notAMethod: 42
        };
        scopeDatabaseCalls(database);
        return { database, seen };
    }

    it('gives each top-level call a scope of its own, shared by the calls made inside it', async () => {
        const { database, seen } = facade();
        await database.outer();
        expect(seen.outer).toBeInstanceOf(Scope);
        expect(seen.inner).toBe(seen.outer);
        const first = seen.outer;
        await database.outer();
        expect(seen.outer).not.toBe(first);
    });

    it('runs begin and commit with no scope', () => {
        const { database, seen } = facade();
        callScope.run(new Scope(), () => {
            database.begin();
            database.commit();
        });
        expect(seen.begin).toBeUndefined();
        expect(seen.commit).toBeUndefined();
    });

    it('closes the scope it opened once the call settles, not before', async () => {
        const { database, seen } = facade();
        const call = database.outer();
        expect(seen.outer.closed).toBe(false);
        await call;
        await nextTurn();
        expect(seen.outer.closed).toBe(true);
        expect(database.sync().closed).toBe(true);
    });

    it('closes the scope of a call that throws', () => {
        const { database, seen } = facade();
        expect(() => database.throws()).toThrow('sync failure');
        expect(seen.throws.closed).toBe(true);
    });

    it('opens a fresh scope for a call made from a closed one', async () => {
        const { database, seen } = facade();
        const closed = new Scope();
        closed.closed = true;
        await callScope.run(closed, () => database.inner());
        expect(seen.inner).not.toBe(closed);
        expect(seen.inner).toBeInstanceOf(Scope);
    });

    it('leaves a caller’s own scope open', async () => {
        const { database } = facade();
        const scope = new Scope();
        await callScope.run(scope, () => database.inner());
        expect(scope.closed).toBe(false);
    });
});

describe('statement tracking', () => {
    it('keeps a long-lived scope bounded by what is still pending', async () => {
        const scope = new Scope('background');
        await runInScope(scope, async () => {
            for (let i = 0; i < 500; i += 1) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- a batch loop, one statement after another
                await trackStatement(Promise.resolve(i));
            }
        });
        await nextTurn();
        expect(scope.tracked).toBe(500);
        expect(scope.statements.size).toBe(0);
    });

    it('reports the first failure in issue order, after its statement has left the set', async () => {
        const scope = new Scope('interactive');
        const first = new Error('first');
        let failLater: (err: Error) => void = () => {};
        runInScope(scope, () => {
            void trackStatement(new Promise((_resolve, reject) => (failLater = reject))).catch(() => {});
            void trackStatement(Promise.reject(new Error('second'))).catch(() => {});
        });
        await nextTurn();
        expect(scope.statements.size).toBe(1);
        failLater(first);
        expect(await settled(scope)).toBe(first);
        expect(scope.statements.size).toBe(0);
    });

    it('waits for a statement a dropped chain issues after one it awaited', async () => {
        const scope = new Scope('interactive');
        let finishFirst: () => void = () => {};
        const followUp = new Error('follow-up');
        runInScope(scope, () => {
            // Not awaited by the call: awaits one statement, then issues another.
            void (async () => {
                await trackStatement(new Promise<void>((resolve) => (finishFirst = resolve)));
                await Promise.resolve();
                await Promise.resolve();
                await trackStatement(Promise.reject(followUp));
            })().catch(() => {});
        });
        const outcome = settled(scope);
        finishFirst();
        expect(await outcome).toBe(followUp);
        expect(scope.statements.size).toBe(0);
    });
});
