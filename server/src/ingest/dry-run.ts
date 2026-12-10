/**
 * The dry run of device ingest: the server runs every device line through
 * upstream's game-log flow but stores no row of it, and compares each row it
 * would have stored with the one the desktop stored for the same line, as the
 * desktop still does. It is the check that the flow behaves the same on the
 * server before the server becomes the one writer of game-log rows.
 *
 * - **Capture.** In an ingest context marked `dryRun`, the writers a log line can reach return what upstream's write
 *   returns (the entry, with `rowId: 0`), and send no statement. Any other write in such a context is refused by the
 *   database gateway and logged (`refuseDryRunWrite`), as a config write a line causes is by the config wrapper.
 * - **Compare.** The desktop's calls of the same writers (any client caller) are observed as well. Both sides are keyed
 *   by the table's unique key and held until the other side arrives, for at most the settle window (2 minutes), or
 *   until the device's play closes. A key found on one side only, or with different columns, is logged at `warn` as
 *   `ingest dry-run difference`, with the line, its file and number, and both rows.
 * - **Ends of play.** The server ends each instance in a device's replay context by session rules. When the game stops,
 *   the desktop's game-running flow ends the same instance at its own clock, a moment from the device's time the server
 *   stamps it with: those rows are paired with the server's when their times are within a few seconds. When a play ends
 *   unwatched, or a replayed world change ends an instance, the desktop's own start-up replay writes nothing, and a row
 *   of the server's with no match is counted as explained, unless the desktop wrote a "left" row of its own for that
 *   player and location: the server's is then an extra or stale one, and reported. When a session opens, the desktop's
 *   flow ends whatever instance its store held, which the server clears without writing; those rows of the desktop's,
 *   arriving within the settle window, are counted as explained too.
 *
 * The counters are in memory only and start again at zero after a restart; the
 * `warn` lines are the record. At shutdown, comparisons still waiting are
 * logged as unsettled, with their keys, and not counted.
 */
import { ROW_SET_FIELDS } from '../../../shared/protocol/row-sets.ts';
import type { RowSetType } from '../../../shared/protocol/messages.ts';
import { log } from '../log.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import { currentIngestContext, type IngestContext } from './context.ts';

/** How long one side of a comparison waits for the other. */
export const SETTLE_WINDOW_MS = 2 * 60 * 1000;

/**
 * How far apart the two sides' times may be for the end of an instance when
 * the game stops: the device stamps it when its reader sees the stop, the
 * desktop when its own loop does, each checking once a second.
 */
export const STOP_TOLERANCE_MS = 10_000;

const SWEEP_INTERVAL_MS = 10_000;

type Entry = Record<string, any>;

/** A writer's table, its stored fields and its unique key (`src/services/database/index.js`'s `UNIQUE` clauses). */
type RowRule = { table: string; set: RowSetType; key: (entry: Entry) => unknown[] };

const ROW_WRITERS: Record<string, RowRule> = {
    addGamelogLocationToDatabase: {
        table: 'gamelog_location',
        set: 'gamelog.location',
        key: (e) => [e.created_at, e.location]
    },
    addGamelogJoinLeaveToDatabase: {
        table: 'gamelog_join_leave',
        set: 'gamelog.joinLeave',
        key: (e) => [e.created_at, e.type, e.displayName]
    },
    addGamelogPortalSpawnToDatabase: {
        table: 'gamelog_portal_spawn',
        set: 'gamelog.portalSpawn',
        key: (e) => [e.created_at, e.displayName]
    },
    addGamelogVideoPlayToDatabase: {
        table: 'gamelog_video_play',
        set: 'gamelog.videoPlay',
        key: (e) => [e.created_at, e.videoUrl]
    },
    addGamelogResourceLoadToDatabase: {
        table: 'gamelog_resource_load',
        set: 'gamelog.resourceLoad',
        key: (e) => [e.created_at, e.resourceUrl]
    },
    addGamelogEventToDatabase: { table: 'gamelog_event', set: 'gamelog.event', key: (e) => [e.created_at, e.data] },
    addGamelogExternalToDatabase: {
        table: 'gamelog_external',
        set: 'gamelog.external',
        key: (e) => [e.created_at, e.message]
    }
};

const BULK_JOIN_LEAVE = 'addGamelogJoinLeaveBulk';
const LOCATION_TIME = 'updateGamelogLocationTimeToDatabase';

/** Writers a log line can reach that update a row rather than add one: intercepted, and compared where keyed. */
const OTHER_WRITERS = [LOCATION_TIME, 'updateGamelogVideoPlayName', 'addAvatarTimeSpent', 'recordNotificationDelivery'];

/** Every writer a log line can reach. */
export const DRY_RUN_WRITERS: readonly string[] = [...Object.keys(ROW_WRITERS), BULK_JOIN_LEAVE, ...OTHER_WRITERS];

export type DryRunCounts = {
    matched: number;
    serverOnly: number;
    desktopOnly: number;
    differs: number;
    explained: number;
    /** Write statements and config writes refused in a dry-run line */
    refusedWrites: number;
};

/** `near`: a row of a stop, whose time the desktop takes from its own clock. */
type Side = { row: Entry; context: IngestContext | null; explained: boolean; near?: boolean };

type Pending = { table: string; key: unknown[]; server?: Side; desktop?: Side; deadline: number };

/** An instance the desktop ends when a session opens: its location, when it was entered, and who was still there. */
type SessionEnd = { location: string; createdAt: string | null; players: Set<string>; until: number };

type ContextLike = { location?: string | null; date?: number | null; players?: unknown[] } | null | undefined;

/** Only what the table stores, so a client's extra fields do not count as a difference. */
function columns(set: RowSetType | null, entry: Entry): Entry {
    if (set === null) {
        return { ...entry };
    }
    const stored: Entry = {};
    for (const field of ROW_SET_FIELDS[set]) {
        stored[field] = entry[field] ?? null;
    }
    return stored;
}

function sameRow(a: Entry, b: Entry): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/** Whether two times, as ISO text, are within the stop tolerance. */
function withinTolerance(a: unknown, b: unknown): boolean {
    const gap = Math.abs(Date.parse(String(a)) - Date.parse(String(b)));
    return Number.isFinite(gap) && gap <= STOP_TOLERANCE_MS;
}

/** The same row, but for the times each side took from its own clock, within the stop tolerance. */
function nearlySameRow(a: Entry, b: Entry): boolean {
    const { created_at: aAt, time: aTime, ...aRest } = a;
    const { created_at: bAt, time: bTime, ...bRest } = b;
    const timeClose =
        typeof aTime === 'number' && typeof bTime === 'number'
            ? Math.abs(aTime - bTime) <= STOP_TOLERANCE_MS
            : aTime === bTime;
    return sameRow(aRest, bRest) && timeClose && (aAt === bAt || withinTolerance(aAt, bAt));
}

/** The line's place, for a difference's log line. */
function lineOf(context: IngestContext | null | undefined) {
    if (!context) {
        return null;
    }
    return { deviceId: context.deviceId, n: context.n, file: context.item?.[0] ?? null, line: context.item ?? null };
}

export class DryRunComparator {
    readonly counts: DryRunCounts = {
        matched: 0,
        serverOnly: 0,
        desktopOnly: 0,
        differs: 0,
        explained: 0,
        refusedWrites: 0
    };
    readonly settleMs: number;
    #now: () => number;
    #pending = new Map<string, Pending>();
    /** Keys already compared, kept a window so a repeat of either side (an ignored insert) is not a new difference */
    #settled = new Map<string, number>();
    #timer: ReturnType<typeof setInterval> | null = null;
    #sessionEnds: SessionEnd[] = [];
    /** The players, by location, the desktop wrote a "left" row for, and when */
    #desktopLeft = new Map<string, number>();

    constructor({ settleMs = SETTLE_WINDOW_MS, now = Date.now }: { settleMs?: number; now?: () => number } = {}) {
        this.settleMs = settleMs;
        this.#now = now;
    }

    /** Settles expired comparisons on a timer, until `stop`. */
    start(intervalMs = SWEEP_INTERVAL_MS): this {
        this.#timer ??= setInterval(() => this.sweep(), intervalMs);
        this.#timer.unref?.();
        return this;
    }

    /**
     * A row the server computed for a device line. `explained` marks a row the
     * desktop is not expected to write; `near`, one it writes at its own clock.
     */
    server(table: string, key: unknown[], row: Entry, options: { explained?: boolean; near?: boolean } = {}) {
        this.#arrive('server', table, key, {
            row,
            context: currentIngestContext(),
            explained: options.explained === true,
            near: options.near === true
        });
    }

    /** A row the desktop wrote. */
    desktop(table: string, key: unknown[], row: Entry) {
        if (table === 'gamelog_join_leave' && row.type === 'OnPlayerLeft') {
            this.#desktopLeft.set(JSON.stringify([row.location ?? null, row.displayName ?? null]), this.#now());
        }
        this.#arrive('desktop', table, key, { row, context: null, explained: this.#endsSession(table, key, row) });
    }

    /**
     * A device's session opened: the desktop's game-running flow ends the
     * instance its store held, at its clock, while the server clears its own
     * without writing.
     */
    noteSessionOpen(_deviceId: string, context: ContextLike) {
        if (!context?.location) {
            return;
        }
        const players = new Set(
            (context.players ?? []).map((player) => String((player as { userId?: string })?.userId ?? ''))
        );
        this.#sessionEnds.push({
            location: context.location,
            createdAt: typeof context.date === 'number' && context.date > 0 ? new Date(context.date).toJSON() : null,
            players,
            until: this.#now() + this.settleMs
        });
        // The desktop may have noticed the start, and written its rows, before the server reached the state event.
        for (const pending of this.#pending.values()) {
            if (pending.desktop !== undefined && pending.server === undefined) {
                pending.desktop.explained ||= this.#endsSession(pending.table, pending.key, pending.desktop.row);
            }
        }
    }

    /** Whether a desktop row is one a recent change of game state wrote. */
    #endsSession(table: string, key: unknown[], row: Entry): boolean {
        const now = this.#now();
        this.#sessionEnds = this.#sessionEnds.filter((end) => end.until > now);
        return this.#sessionEnds.some((end) => {
            if (table === 'gamelog_location.time') {
                return end.createdAt !== null && key[0] === end.createdAt;
            }
            return (
                table === 'gamelog_join_leave' &&
                row.type === 'OnPlayerLeft' &&
                row.location === end.location &&
                end.players.has(String(row.userId ?? ''))
            );
        });
    }

    /** Comparisons waiting, for tests and health. */
    get pending(): number {
        return this.#pending.size;
    }

    #arrive(side: 'server' | 'desktop', table: string, key: unknown[], value: Side) {
        const keyText = JSON.stringify([table, ...key]);
        const now = this.#now();
        const settledAt = this.#settled.get(keyText);
        if (settledAt !== undefined && now - settledAt < this.settleMs) {
            return;
        }
        const pending = this.#pending.get(keyText) ?? this.#nearby(side, table, key, value);
        if (pending === undefined) {
            this.#pending.set(keyText, { table, key, [side]: value, deadline: now + this.settleMs });
            return;
        }
        if (pending[side] !== undefined) {
            // A second insert of the same key stores nothing: upstream inserts with `OR IGNORE`.
            return;
        }
        pending[side] = value;
        this.#settle(keyText, pending);
    }

    /**
     * A row of a stop waiting for its other side under another key: the same
     * key but for a time within the tolerance. Only "left" rows carry their
     * time in the key; a location's time is keyed by when it was entered.
     */
    #nearby(side: 'server' | 'desktop', table: string, key: unknown[], value: Side): Pending | undefined {
        if (table !== 'gamelog_join_leave') {
            return undefined;
        }
        const other = side === 'server' ? 'desktop' : 'server';
        for (const pending of this.#pending.values()) {
            const candidate = pending[other];
            if (
                pending.table === table &&
                pending[side] === undefined &&
                candidate !== undefined &&
                (side === 'server' ? value.near : candidate.near) &&
                JSON.stringify(pending.key.slice(1)) === JSON.stringify(key.slice(1)) &&
                withinTolerance(pending.key[0], key[0])
            ) {
                return pending;
            }
        }
        return undefined;
    }

    #settle(keyText: string, pending: Pending) {
        const now = this.#now();
        if (!this.#pending.delete(keyText)) {
            // Paired under the other side's key, which is settled too.
            for (const [text, entry] of this.#pending) {
                if (entry === pending) {
                    this.#pending.delete(text);
                    this.#settled.set(text, now);
                }
            }
        }
        this.#settled.set(keyText, now);
        const { server, desktop } = pending;
        if (server !== undefined && desktop !== undefined) {
            if (server.near ? nearlySameRow(server.row, desktop.row) : sameRow(server.row, desktop.row)) {
                this.counts.matched++;
                return;
            }
            this.counts.differs++;
            this.#report('differs', pending);
            return;
        }
        if (server !== undefined) {
            if (server.explained && !this.#desktopEndedToo(server.row)) {
                this.counts.explained++;
                return;
            }
            this.counts.serverOnly++;
            this.#report('serverOnly', pending);
            return;
        }
        if (desktop?.explained) {
            this.counts.explained++;
            return;
        }
        this.counts.desktopOnly++;
        this.#report('desktopOnly', pending);
    }

    #report(kind: 'differs' | 'serverOnly' | 'desktopOnly', pending: Pending) {
        log.warn('ingest dry-run difference', {
            kind,
            table: pending.table,
            key: pending.key,
            ...lineOf(pending.server?.context),
            server: pending.server?.row ?? null,
            desktop: pending.desktop?.row ?? null
        });
    }

    /**
     * Whether the desktop already wrote a "left" row for the player and
     * location of a server row that ends a play: the server's is then an extra
     * or stale one, not an end the desktop never saw.
     */
    #desktopEndedToo(row: Entry): boolean {
        return (
            row.type === 'OnPlayerLeft' &&
            this.#desktopLeft.has(JSON.stringify([row.location ?? null, row.displayName ?? null]))
        );
    }

    /** Settles every comparison whose window has passed. */
    sweep() {
        const now = this.#now();
        for (const [keyText, pending] of this.#pending) {
            if (pending.deadline <= now) {
                this.#settle(keyText, pending);
            }
        }
        for (const [keyText, at] of this.#settled) {
            if (now - at >= this.settleMs) {
                this.#settled.delete(keyText);
            }
        }
        for (const [player, at] of this.#desktopLeft) {
            if (now - at >= 2 * this.settleMs) {
                this.#desktopLeft.delete(player);
            }
        }
    }

    /**
     * The device's play closed (a `vrc-quit` line, a change of log file, or
     * the game reported stopped): the rows the server computed from it are
     * settled now. The desktop's wait their window, since the server may not
     * have reached their lines yet; so do the server's rows of a stop, which
     * the desktop writes when its own loop sees it, and those of a play the
     * desktop did not watch, which count as explained only if the desktop
     * writes no "left" row of its own for the same player meanwhile.
     */
    closePlay(deviceId: string) {
        for (const [keyText, pending] of this.#pending) {
            if (
                pending.desktop === undefined &&
                pending.server?.context?.deviceId === deviceId &&
                pending.server.near !== true &&
                !pending.server.explained
            ) {
                this.#settle(keyText, pending);
            }
        }
    }

    /** A write a dry-run line tried to make, refused. */
    noteRefused() {
        this.counts.refusedWrites++;
    }

    /** Logs what is still waiting as unsettled, not as differences, and stops the timer. */
    stop() {
        if (this.#timer !== null) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
        if (this.#pending.size > 0) {
            log.info('ingest dry-run comparisons unsettled at shutdown', {
                keys: [...this.#pending.values()].map((pending) => [pending.table].concat(pending.key as string[]))
            });
        }
        this.#pending.clear();
    }
}

let active: DryRunComparator | null = null;

/** The comparator the server reports in health; none until `serve` starts one. */
export function dryRunComparator(): DryRunComparator | null {
    return active;
}

export function setDryRunComparator(comparator: DryRunComparator | null): void {
    active = comparator;
}

/** Whether the current work is a dry-run device line. */
export function inDryRun(): boolean {
    return currentIngestContext()?.dryRun === true;
}

/** Logs and counts a write refused in a dry-run line. */
export function refuseDryRunWrite(what: string, detail: Record<string, unknown> = {}): void {
    active?.noteRefused();
    log.warn('ingest dry-run refused a write', { what, ...detail, ...lineOf(currentIngestContext()) });
}

/** A client's write: the desktop's own row of a line, observed for the comparison. */
function isDesktopWrite(): boolean {
    return currentIngestContext() === null && currentCaller() !== SERVER_CALLER;
}

/** How the current line's rows compare, when they end an instance by session rules. */
function sessionEndOptions(): { explained: boolean; near: boolean } {
    const sessionEnd = currentIngestContext()?.sessionEnd;
    return { explained: sessionEnd === 'past', near: sessionEnd === 'stop' };
}

function snapshot(entry: unknown): Entry {
    return entry !== null && typeof entry === 'object' ? structuredClone({ ...(entry as Entry) }) : {};
}

/**
 * Wraps the writers a log line can reach, in place: in a dry-run line they
 * compute and record their row and send nothing; a client's call is observed
 * and then runs as before. Installed above the commit gate, so a captured row
 * is never announced.
 *
 * @param comparator Read at each call, so the server can start it after the database opens
 */
export function installDryRunCapture(
    database: Record<string, any>,
    comparator: () => DryRunComparator | null = dryRunComparator
): void {
    for (const [method, rule] of Object.entries(ROW_WRITERS)) {
        const original = database[method];
        if (typeof original !== 'function') {
            continue;
        }
        database[method] = function dryRunCapture(this: unknown, entry: Entry, ...rest: unknown[]) {
            if (inDryRun()) {
                const row = snapshot(entry);
                comparator()?.server(rule.table, rule.key(row), columns(rule.set, row), sessionEndOptions());
                return Promise.resolve({ ...entry, rowId: 0 });
            }
            if (isDesktopWrite()) {
                const row = snapshot(entry);
                comparator()?.desktop(rule.table, rule.key(row), columns(rule.set, row));
            }
            return original.call(this, entry, ...rest);
        };
    }

    const bulk = database[BULK_JOIN_LEAVE];
    if (typeof bulk === 'function') {
        const rule = ROW_WRITERS.addGamelogJoinLeaveToDatabase;
        database[BULK_JOIN_LEAVE] = function dryRunCapture(this: unknown, entries: Entry[], ...rest: unknown[]) {
            if (inDryRun()) {
                const list = Array.isArray(entries) ? entries : [];
                for (const entry of list) {
                    const row = snapshot(entry);
                    comparator()?.server(rule.table, rule.key(row), columns(rule.set, row), sessionEndOptions());
                }
                return Promise.resolve(list.map((entry) => Object.assign({}, entry, { rowId: 0 })));
            }
            // A client's bulk write reaches the single writer for each entry, which observes it there.
            return bulk.call(this, entries, ...rest);
        };
    }

    for (const method of OTHER_WRITERS) {
        const original = database[method];
        if (typeof original !== 'function') {
            continue;
        }
        database[method] = function dryRunCapture(this: unknown, ...args: any[]) {
            if (inDryRun()) {
                if (method === LOCATION_TIME) {
                    const row = snapshot(args[0]);
                    comparator()?.server(
                        'gamelog_location.time',
                        [row.created_at],
                        { time: row.time ?? null },
                        sessionEndOptions()
                    );
                }
                // Upstream's update methods return nothing; `recordNotificationDelivery` is awaited.
                return method === 'recordNotificationDelivery' ? Promise.resolve(undefined) : undefined;
            }
            if (method === LOCATION_TIME && isDesktopWrite()) {
                const row = snapshot(args[0]);
                comparator()?.desktop('gamelog_location.time', [row.created_at], { time: row.time ?? null });
            }
            return original.apply(this, args);
        };
    }
}
