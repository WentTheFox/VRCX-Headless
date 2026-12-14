/**
 * Records the call scope each statement sent through `window.SQLite` carries,
 * to check which piece of work a statement was counted as part of.
 */
import { callScope, type Scope } from '../../src/db/scopes.ts';

export type ScopedStatement = { sql: string; scope: Scope | undefined };

/** Wraps `window.SQLite` until `restore()` is called. */
export function recordStatementScopes(): { statements: ScopedStatement[]; restore: () => void } {
    const target = globalThis.SQLite;
    const statements: ScopedStatement[] = [];
    const wrap = (method: string) => (sql: string, args?: unknown) => {
        statements.push({ sql, scope: callScope.getStore() });
        return target[method](sql, args);
    };
    globalThis.SQLite = {
        Execute: wrap('Execute'),
        ExecuteJson: wrap('ExecuteJson'),
        ExecuteNonQuery: wrap('ExecuteNonQuery'),
        ExecuteInsert: wrap('ExecuteInsert')
    };
    return {
        statements,
        restore: () => {
            globalThis.SQLite = target;
        }
    };
}
