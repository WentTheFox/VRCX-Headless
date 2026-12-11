/**
 * Upstream's own transaction statements, rewritten as a savepoint for a call
 * that already runs in a transaction the gateway opened for it. Three
 * upstream methods issue their own `BEGIN`/`COMMIT`/`ROLLBACK`
 * (`replaceActivitySessionsV2`, `appendActivitySessionsV2`,
 * `saveMutualGraphSnapshot`); SQLite refuses a `BEGIN` inside a transaction,
 * so inside the outer one theirs become:
 *
 * | upstream   | sent                              |
 * | ---------- | --------------------------------- |
 * | `BEGIN`    | `SAVEPOINT x`                     |
 * | `COMMIT`   | `RELEASE x`                       |
 * | `ROLLBACK` | `ROLLBACK TO x`, then `RELEASE x` |
 *
 * `ROLLBACK TO` alone leaves the savepoint open, hence the `RELEASE`; they are
 * two statements because the worker prepares one statement at a time. The
 * rules for when each is sent live with the gateway (`gateway.ts`).
 *
 * Only exact statements match: `ROLLBACK TO x`, `BEGIN` with anything after
 * it but its mode, or two statements in one string are left as they are.
 */

export type TransactionStatement = 'begin' | 'commit' | 'rollback';

const BEGIN = /^\s*BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?\s*;?\s*$/i;
const COMMIT = /^\s*(COMMIT|END)(\s+TRANSACTION)?\s*;?\s*$/i;
const ROLLBACK = /^\s*ROLLBACK(\s+TRANSACTION)?\s*;?\s*$/i;

/** Which transaction statement `sql` is, if it is exactly one; null for anything else. */
export function transactionStatement(sql: string): TransactionStatement | null {
    if (BEGIN.test(sql)) {
        return 'begin';
    }
    if (COMMIT.test(sql)) {
        return 'commit';
    }
    if (ROLLBACK.test(sql)) {
        return 'rollback';
    }
    return null;
}

/**
 * The statements to send in place of `sql` inside an outer transaction, with
 * `name` as the savepoint.
 *
 * @returns `[sql]` unchanged for anything but an exact `BEGIN`, `COMMIT`/`END` or `ROLLBACK`
 */
export function rewriteForSavepoint(sql: string, name: string): string[] {
    switch (transactionStatement(sql)) {
        case 'begin':
            return [`SAVEPOINT ${name}`];
        case 'commit':
            return [`RELEASE ${name}`];
        case 'rollback':
            return [`ROLLBACK TO ${name}`, `RELEASE ${name}`];
        default:
            return [sql];
    }
}

/** SQLite's own text for the refusals the rewrite makes itself, so callers see what they would see without it. */
export const NESTED_BEGIN_MESSAGE = 'cannot start a transaction within a transaction';
export const STRAY_COMMIT_MESSAGE = 'cannot commit - no transaction is active';
export const STRAY_ROLLBACK_MESSAGE = 'cannot rollback - no transaction is active';
