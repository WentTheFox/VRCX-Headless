/**
 * What a client may ask of the `db` RPC target (`server/src/rpc.js`), and the
 * limits its arguments are held to. The target used to accept every method on
 * upstream's `database` facade; most of them are what a client needs, but a
 * few belong to the server alone:
 *
 * - `begin`/`commit`: a client could hold the only writer's transaction open
 *   across two requests. No `src/**` caller uses them.
 * - The migrations and one-off table fixes (`tableAlter.js`, `tableFixes.js`):
 *   the server runs them itself when it starts (`src/stores/vrcx.js`'s
 *   `updateDatabaseVersion`, or the `migrate` command), before any client
 *   connects, so a client reaching them would be a second, concurrent
 *   migrator. They are read from upstream's own modules, so a migration
 *   upstream adds later is covered without a change here.
 *
 * Sizes: the table and search limits are clamped to the range upstream's own
 * settings dialog allows (`src/shared/constants/settings.js`), so a request
 * can't ask for more rows than the UI ever could. A size that isn't a finite
 * number is dropped, which lets the method's own default apply.
 *
 * This is the start of the per-method classification proposed for the
 * single-owner sync work (each facade method gets a class); until then, every
 * method not refused here stays callable.
 */
import { tableAlter } from '../../src/services/database/tableAlter.js';
import { tableFixes } from '../../src/services/database/tableFixes.js';
import {
    SEARCH_LIMIT_MAX,
    SEARCH_LIMIT_MIN,
    TABLE_MAX_SIZE_MAX,
    TABLE_MAX_SIZE_MIN
} from '../../src/shared/constants/settings.js';

/** Facade methods only the server itself may run. */
export const SERVER_ONLY_DB_METHODS = new Set([
    'begin',
    'commit',
    ...Object.keys(tableAlter),
    ...Object.keys(tableFixes)
]);

/**
 * Argument position of a row limit, and the range it is clamped to.
 * @type {Record<string, { index: number; min: number; max: number }>}
 */
const SIZE_ARGUMENTS = {
    setMaxTableSize: { index: 0, min: TABLE_MAX_SIZE_MIN, max: TABLE_MAX_SIZE_MAX },
    setSearchTableSize: { index: 0, min: SEARCH_LIMIT_MIN, max: SEARCH_LIMIT_MAX },
    lookupFeedDatabase: { index: 2, min: 1, max: TABLE_MAX_SIZE_MAX },
    lookupGameLogDatabase: { index: 2, min: 1, max: TABLE_MAX_SIZE_MAX },
    lookupNotificationDatabase: { index: 3, min: 1, max: TABLE_MAX_SIZE_MAX },
    searchFeedDatabase: { index: 3, min: 1, max: SEARCH_LIMIT_MAX },
    searchGameLogDatabase: { index: 3, min: 1, max: SEARCH_LIMIT_MAX }
};

/**
 * @param {string} method
 * @returns {string | null} Why the call is refused, or null if it may run
 */
export function refuseDbMethod(method) {
    return SERVER_ONLY_DB_METHODS.has(method)
        ? `database.${method} is run by the server only`
        : null;
}

/**
 * Clamps a call's row-limit argument, if the method has one.
 * @param {string} method
 * @param {unknown[]} args Decoded call arguments; not modified
 * @returns {unknown[]}
 */
export function limitDbArguments(method, args) {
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
