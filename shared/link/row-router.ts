/**
 * Shows the rows the server commits (`row` messages) in a client's Feed and
 * Game Log, and re-reads the sets a row cannot carry (`changed`), now that
 * the server alone writes what VRChat's events cause
 * (docs/specs/single-owner-sync/05-commit-gate.md).
 *
 * A pushed row and a table lookup's reply travel on different connections,
 * so either can arrive first. While a lookup of a table, or this client's
 * own row-returning write to it, is in flight, the table's pushes are held,
 * and applied one task after the reply, once upstream's loader has assigned
 * the table; a row whose key the reply or the write returned, or that was
 * already applied, is skipped. A key is the table and the `rowId`: every
 * table has its own id sequence.
 *
 * Every call into upstream is an injected action, so nothing here imports
 * upstream (docs/specs/single-owner-sync/08-structure-and-tooling.md).
 */
import type { ChangedType, RowSetType } from '../protocol/messages.ts';
import { lookupRowTable, ROW_SET_TABLES } from '../protocol/row-sets.ts';

/** The two tables a client shows: one feed lookup covers the five feed tables, one game-log lookup the seven. */
export type RowGroup = 'feed' | 'gamelog';

export type RowRouterActions = {
    addFeedEntry: (row: Record<string, unknown>) => unknown;
    addGameLog: (row: Record<string, unknown>) => unknown;
    queueFeedNoty: (row: Record<string, unknown>) => unknown;
    addSharedFeedEntry: (row: Record<string, unknown>) => unknown;
    initFriendLogHistoryTable: () => unknown;
    /** The table's reload, which reads without writing the filter settings (`client-web/shims/table-reload.ts`). */
    reloadTable: (group: RowGroup) => unknown;
};

export const ROW_ROUTER_LIMITS = {
    /** More rows than this for one table within `burstWindowMs` are dropped, and the table reloaded once. */
    burstRows: 200,
    burstWindowMs: 1_000,
    /** Keys applied since a table's last lookup; past this, the table is reloaded. */
    appliedMax: 5_000,
    /** Lets the client's own derivation run first, so the re-read replaces its local entry. */
    changedDelayMs: 2_000,
    /** How long a write the shim did not send is remembered, to match the row the server pushes for it. */
    droppedMs: 60_000,
    unmatchedLogMs: 60_000
};

/** The lookups that fill a table, by method. */
export const LOOKUP_GROUPS: Readonly<Record<string, RowGroup>> = Object.freeze({
    lookupFeedDatabase: 'feed',
    searchFeedDatabase: 'feed',
    lookupGameLogDatabase: 'gamelog',
    searchGameLogDatabase: 'gamelog'
});

/** The router's entries: every pushed set, and the action that shows its rows. */
export const ROW_ROUTES: Readonly<Record<RowSetType, 'addFeedEntry' | 'addGameLog'>> = Object.freeze(
    Object.fromEntries(
        Object.keys(ROW_SET_TABLES).map((set) => [set, set.startsWith('feed.') ? 'addFeedEntry' : 'addGameLog'])
    ) as Record<RowSetType, 'addFeedEntry' | 'addGameLog'>
);

export function tableGroup(table: string): RowGroup {
    return table.startsWith('feed_') ? 'feed' : 'gamelog';
}

const GROUP_TABLES: Readonly<Record<RowGroup, readonly string[]>> = {
    feed: Object.values(ROW_SET_TABLES).filter((table) => tableGroup(table) === 'feed'),
    gamelog: Object.values(ROW_SET_TABLES).filter((table) => tableGroup(table) === 'gamelog')
};

export type RouterTimers = {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
};

const defaultTimers: RouterTimers = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
};

function droppedKey(set: string, userId: unknown) {
    return `${set}\u0000${typeof userId === 'string' ? userId : JSON.stringify(userId ?? null)}`;
}

type PushedRow = { set: RowSetType; row: Record<string, unknown> };

type TableState = {
    holds: number;
    held: PushedRow[];
    applied: Set<unknown>;
    burstStart: number;
    burstCount: number;
    /** Set while a burst is being dropped; the reload runs once the table is quiet again. */
    burstTimer: unknown;
};

export type RowRouter = ReturnType<typeof createRowRouter>;

export function createRowRouter({
    actions,
    clientId,
    timers = defaultTimers,
    now = Date.now,
    log = console
}: {
    actions: RowRouterActions;
    /** This client's id: a `changed` it caused is not re-read. */
    clientId: () => string;
    timers?: RouterTimers;
    now?: () => number;
    log?: Pick<Console, 'error' | 'warn'>;
}) {
    const tables = new Map<string, TableState>();
    /** Writes of rows the shim answered without sending, by set and user: `{ at, bio }`. */
    const dropped = new Map<string, { at: number; bio: unknown }[]>();
    const changedTimers = new Map<ChangedType['set'], unknown>();
    const reloading = new Set<RowGroup>();
    let unmatchedTotal = 0;
    let unmatchedSinceLog = 0;
    let unmatchedLogTimer: unknown = null;

    function state(table: string): TableState {
        let entry = tables.get(table);
        if (!entry) {
            entry = { holds: 0, held: [], applied: new Set(), burstStart: 0, burstCount: 0, burstTimer: null };
            tables.set(table, entry);
        }
        return entry;
    }

    function run(what: string, fn: () => unknown) {
        try {
            const result = fn();
            if (result && typeof (result as Promise<unknown>).then === 'function') {
                (result as Promise<unknown>).catch((err) => log.error(`Row router: ${what} failed`, err));
            }
        } catch (err) {
            log.error(`Row router: ${what} failed`, err);
        }
    }

    /** Reloads a table, once at a time; its lookup goes through the shim, which resets the applied keys. */
    function reload(group: RowGroup) {
        for (const table of GROUP_TABLES[group]) {
            state(table).applied.clear();
        }
        if (reloading.has(group)) {
            return;
        }
        reloading.add(group);
        Promise.resolve()
            .then(() => actions.reloadTable(group))
            .catch((err) => log.error(`Row router: reloading the ${group} table failed`, err))
            .finally(() => reloading.delete(group));
    }

    function recentDrops(set: string, userId: unknown) {
        const key = droppedKey(set, userId);
        const list = dropped.get(key);
        if (!list) {
            return [];
        }
        const cutoff = now() - ROW_ROUTER_LIMITS.droppedMs;
        const fresh = list.filter((entry) => entry.at >= cutoff);
        if (fresh.length === 0) {
            dropped.delete(key);
        } else if (fresh.length !== list.length) {
            dropped.set(key, fresh);
        }
        return fresh;
    }

    function countUnmatched() {
        unmatchedTotal += 1;
        unmatchedSinceLog += 1;
        if (unmatchedLogTimer === null) {
            unmatchedLogTimer = timers.setTimeout(() => {
                unmatchedLogTimer = null;
                log.warn(
                    `Row router: ${unmatchedSinceLog} pushed feed row(s) in the last minute had no matching local entry (${unmatchedTotal} in all)`
                );
                unmatchedSinceLog = 0;
            }, ROW_ROUTER_LIMITS.unmatchedLogMs);
        }
    }

    function applyOne({ set, row }: PushedRow) {
        const table = ROW_SET_TABLES[set];
        const entry = state(table);
        const key = row.rowId;
        if (key !== undefined && key !== null) {
            if (entry.applied.has(key)) {
                return;
            }
            entry.applied.add(key);
        }
        if (ROW_ROUTES[set] === 'addGameLog') {
            run('adding a game-log row', () => actions.addGameLog(row));
        } else {
            const drops = recentDrops(set, row.userId);
            if (drops.length === 0) {
                countUnmatched();
            }
            run('adding a feed row', () => actions.addFeedEntry(row));
            // The client's own read of the stored profile finds no change once the server has moved it, so
            // the Bio alert comes from the row, unless this client derived the same change itself.
            if (set === 'feed.bio' && !drops.some((drop) => drop.bio === row.bio)) {
                run('the Bio alert', () => actions.queueFeedNoty(row));
                run('the wrist feed', () => actions.addSharedFeedEntry(row));
            }
        }
        if (entry.applied.size > ROW_ROUTER_LIMITS.appliedMax) {
            reload(tableGroup(table));
        }
    }

    function flush(table: string) {
        const entry = state(table);
        if (entry.holds > 0 || entry.held.length === 0) {
            return;
        }
        const held = entry.held;
        entry.held = [];
        for (const pushed of held) {
            applyOne(pushed);
        }
    }

    /** Applies held rows one task after a reply, once the awaiting loader has assigned the table. */
    function release(table: string) {
        const entry = state(table);
        entry.holds = Math.max(0, entry.holds - 1);
        if (entry.holds === 0) {
            timers.setTimeout(() => flush(table), 0);
        }
    }

    /** Counts a table's rows within a second; past the limit, drops them and reloads once it is quiet. */
    function inBurst(table: string, count: number): boolean {
        const entry = state(table);
        const at = now();
        if (entry.burstTimer === null && at - entry.burstStart >= ROW_ROUTER_LIMITS.burstWindowMs) {
            entry.burstStart = at;
            entry.burstCount = 0;
        }
        entry.burstCount += count;
        if (entry.burstTimer === null && entry.burstCount <= ROW_ROUTER_LIMITS.burstRows) {
            return false;
        }
        if (entry.burstTimer !== null) {
            timers.clearTimeout(entry.burstTimer);
        }
        entry.held = [];
        entry.burstTimer = timers.setTimeout(() => {
            entry.burstTimer = null;
            entry.burstStart = 0;
            entry.burstCount = 0;
            reload(tableGroup(table));
        }, ROW_ROUTER_LIMITS.burstWindowMs);
        return true;
    }

    function applyRow(message: { set: RowSetType; rows: Record<string, unknown>[] }) {
        const table = ROW_SET_TABLES[message.set];
        if (!table) {
            log.warn(`Row router: no table for the set ${String(message.set)}`);
            return;
        }
        if (inBurst(table, message.rows.length)) {
            return;
        }
        const entry = state(table);
        for (const row of message.rows) {
            if (entry.holds > 0) {
                entry.held.push({ set: message.set, row });
            } else {
                applyOne({ set: message.set, row });
            }
        }
    }

    function applyChanged(message: { set: ChangedType['set']; by?: string | null }) {
        if (typeof message.by === 'string' && message.by === clientId()) {
            return;
        }
        if (message.set !== 'friendLog' && message.set !== 'gamelog') {
            return;
        }
        if (changedTimers.has(message.set)) {
            return;
        }
        changedTimers.set(
            message.set,
            timers.setTimeout(() => {
                changedTimers.delete(message.set);
                if (message.set === 'friendLog') {
                    run('re-reading the friend log', () => actions.initFriendLogHistoryTable());
                } else {
                    reload('gamelog');
                }
            }, ROW_ROUTER_LIMITS.changedDelayMs)
        );
    }

    /** A lookup that fills `group`'s table has been sent. */
    function lookupStarted(group: RowGroup) {
        for (const table of GROUP_TABLES[group]) {
            state(table).holds += 1;
        }
    }

    /**
     * Its reply: the keys it returned are the table's applied keys from now on.
     *
     * @param rows The reply, or null when the lookup failed
     */
    function lookupSettled(group: RowGroup, rows: unknown) {
        if (Array.isArray(rows)) {
            const replied = new Map<string, Set<unknown>>(GROUP_TABLES[group].map((table) => [table, new Set()]));
            for (const row of rows) {
                const table = lookupRowTable((row as { type?: unknown } | null)?.type);
                replied.get(table ?? '')?.add((row as { rowId?: unknown }).rowId);
            }
            for (const [table, keys] of replied) {
                state(table).applied = keys;
            }
        }
        for (const table of GROUP_TABLES[group]) {
            release(table);
        }
    }

    /** This client's own write of a row to `set`'s table has been sent; upstream adds what it returns. */
    function ownWriteStarted(set: RowSetType) {
        state(ROW_SET_TABLES[set]).holds += 1;
    }

    /** @param result What the write returned: a row, an array of rows, or nothing */
    function ownWriteSettled(set: RowSetType, result: unknown) {
        const table = ROW_SET_TABLES[set];
        const rows = Array.isArray(result) ? result : [result];
        for (const row of rows) {
            const key = (row as { rowId?: unknown } | null | undefined)?.rowId;
            if (key !== undefined && key !== null) {
                state(table).applied.add(key);
            }
        }
        release(table);
    }

    /** The shim answered a write of `set` without sending it: the server writes the row and pushes it. */
    function noteDropped(set: RowSetType, entry: unknown) {
        const fields = (entry ?? {}) as { userId?: unknown; bio?: unknown };
        const key = droppedKey(set, fields.userId);
        const list = recentDrops(set, fields.userId);
        list.push({ at: now(), bio: fields.bio });
        dropped.set(key, list);
    }

    function debugState() {
        return {
            unmatchedPushedRows: unmatchedTotal,
            tables: Object.fromEntries(
                [...tables].map(([table, entry]) => [
                    table,
                    { holds: entry.holds, held: entry.held.length, applied: entry.applied.size }
                ])
            )
        };
    }

    return {
        applyRow,
        applyChanged,
        lookupStarted,
        lookupSettled,
        ownWriteStarted,
        ownWriteSettled,
        noteDropped,
        reload,
        debugState
    };
}
