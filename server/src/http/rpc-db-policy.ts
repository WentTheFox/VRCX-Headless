/**
 * What a client may ask of the `db` RPC target (`server/src/rpc.ts`), and the
 * limits its arguments are held to. The target used to accept every method on
 * upstream's `database` facade; most of them are what a client needs, but a
 * few belong to the server alone:
 *
 * - `begin`/`commit`: a client could hold the only writer's transaction open across two requests. No `src/**` caller uses
 *   them.
 * - The migrations and one-off table fixes (`tableAlter.js`, `tableFixes.js`): the server runs them itself when it starts
 *   (`src/stores/vrcx.js`'s `updateDatabaseVersion`, or the `migrate` command), before any client connects, so a client
 *   reaching them would be a second, concurrent migrator. They are read from upstream's own modules, so a migration
 *   upstream adds later is covered without a change here.
 *
 * Sizes: the table and search limits are clamped to the range upstream's own
 * settings dialog allows (`src/shared/constants/settings.js`), so a request
 * can't ask for more rows than the UI ever could. A size that isn't a finite
 * number is dropped, which lets the method's own default apply.
 *
 * Arguments: SQLite binds values but not identifiers. The values a client can
 * reach are bound by `patches/security/parameterise-user-queries.patch`; the
 * table prefix `initUserTables` builds cannot be, so it runs only for a user id
 * the server confirms (`resolveInitUserTables`). `checkDbArguments` refuses
 * malformed arguments to the methods that patch covers, a second layer that
 * gives a clear error and still holds if a sync drops the patch.
 *
 * Until each database method is classified one by one, these argument checks
 * live here, and every method not refused here stays callable.
 */
import { tableAlter } from '../../../vrcx/src/services/database/tableAlter.js';
import { tableFixes } from '../../../vrcx/src/services/database/tableFixes.js';
import {
    SEARCH_LIMIT_MAX,
    SEARCH_LIMIT_MIN,
    TABLE_MAX_SIZE_MAX,
    TABLE_MAX_SIZE_MIN
} from '../../../vrcx/src/shared/constants/settings.js';

/** Facade methods only the server itself may run. */
export const SERVER_ONLY_DB_METHODS = new Set([
    'begin',
    'commit',
    ...Object.keys(tableAlter),
    ...Object.keys(tableFixes)
]);

/**
 * Argument position of a row limit, and the range it is clamped to.
 */
const SIZE_ARGUMENTS: Record<string, { index: number; min: number; max: number }> = {
    setMaxTableSize: { index: 0, min: TABLE_MAX_SIZE_MIN, max: TABLE_MAX_SIZE_MAX },
    setSearchTableSize: { index: 0, min: SEARCH_LIMIT_MIN, max: SEARCH_LIMIT_MAX },
    lookupFeedDatabase: { index: 2, min: 1, max: TABLE_MAX_SIZE_MAX },
    lookupGameLogDatabase: { index: 2, min: 1, max: TABLE_MAX_SIZE_MAX },
    lookupNotificationDatabase: { index: 3, min: 1, max: TABLE_MAX_SIZE_MAX },
    searchFeedDatabase: { index: 3, min: 1, max: SEARCH_LIMIT_MAX },
    searchGameLogDatabase: { index: 3, min: 1, max: SEARCH_LIMIT_MAX },
    getAvatarHistory: { index: 1, min: 1, max: TABLE_MAX_SIZE_MAX }
};

/**
 * A VRChat user id: `usr_` and a UUID, or the 10-character id of an account
 * created before VRChat moved to UUIDs. Neither shape can carry SQL.
 */
export const USER_ID_RE = /^(?:usr_[0-9a-f-]{36}|[0-9A-Za-z]{10})$/;

function isUserId(value: unknown): boolean {
    return typeof value === 'string' && USER_ID_RE.test(value);
}

/**
 * Per-method argument checks, each returning why the call is refused, or null.
 */
const DB_ARGUMENT_CHECKS: Record<string, (args: unknown[]) => string | null> = {
    getAllUserStats([userIds, displayNames]) {
        if (!Array.isArray(userIds) || !Array.isArray(displayNames)) {
            return 'userIds and displayNames must be arrays';
        }
        if (!userIds.every(isUserId)) {
            return 'every userId must be a user id';
        }
        if (!displayNames.every((name) => typeof name === 'string')) {
            return 'every displayName must be a string';
        }
        return null;
    },
    setFriendLogCurrentArray([rows]) {
        if (!Array.isArray(rows)) {
            return 'the rows must be an array';
        }
        if (!rows.every((row) => row && typeof row === 'object' && Number.isInteger(row.friendNumber))) {
            return 'every friendNumber must be an integer';
        }
        return null;
    },
    getAvatarHistory([currentUserId]) {
        return isUserId(currentUserId) ? null : 'currentUserId must be a user id';
    },
    deleteGameLogInstance([input]) {
        const events = (input as { events?: unknown } | null)?.events;
        if (!Array.isArray(events) || !events.every((event) => Number.isInteger(event))) {
            return 'events must be an array of integers';
        }
        return null;
    }
};

/**
 * @param args Decoded call arguments
 * @returns Why the call is refused, or null if its arguments may reach the facade
 */
export function checkDbArguments(method: string, args: unknown[]): string | null {
    if (!Object.hasOwn(DB_ARGUMENT_CHECKS, method)) {
        return null;
    }
    const refusal = DB_ARGUMENT_CHECKS[method](args);
    return refusal ? `database.${method}: ${refusal}` : null;
}

/**
 * Whether a client's `initUserTables(userId)` may run. The id becomes a table
 * prefix in SQL text, so it must be well formed and the server's own account:
 * the signed-in user, or, when that differs (a client that logged in before the
 * server's stores did, or that has just switched the jar to another saved
 * account), the user the server's own cookie jar answers for.
 *
 * @returns 'skip' to answer ok without touching the facade
 */
export async function resolveInitUserTables(
    userId: unknown,
    context: {
        getCurrentUserId: () => string | null | undefined;
        fetchJarUserId: () => Promise<string | null>;
    }
): Promise<'run' | 'skip'> {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
        return 'skip';
    }
    if (userId === context.getCurrentUserId()) {
        return 'run';
    }
    return (await context.fetchJarUserId()) === userId ? 'run' : 'skip';
}

/**
 * @returns Why the call is refused, or null if it may run
 */
export function refuseDbMethod(method: string): string | null {
    return SERVER_ONLY_DB_METHODS.has(method) ? `database.${method} is run by the server only` : null;
}

/**
 * Clamps a call's row-limit argument, if the method has one.
 *
 * @param args Decoded call arguments; not modified
 */
export function limitDbArguments(method: string, args: unknown[]): unknown[] {
    const rule = Object.hasOwn(SIZE_ARGUMENTS, method) ? SIZE_ARGUMENTS[method] : null;
    if (!rule || args.length <= rule.index) {
        return args;
    }
    const value = args[rule.index];
    const limited = [...args];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        // The setters have no default to fall back on: keep upstream's
        // smallest allowed value rather than storing garbage.
        limited[rule.index] = method.startsWith('set') ? rule.min : undefined;
    } else {
        limited[rule.index] = Math.min(rule.max, Math.max(rule.min, Math.floor(value)));
    }
    return limited;
}
