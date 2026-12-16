/**
 * The device reader: in headless mode the only code that touches the native
 * `LogWatcher` and the game-state calls. Upstream reaches it as
 * `window.LogWatcher`, and the desktop's update loop calls it every second.
 * Every line goes to upstream as the native object would give it, and is
 * copied to the device outbox for the server; device-only types stay out of
 * the outbox, except `vrc-quit`, which ends a past play in a replay.
 *
 * - **Start.** LogWatcher starts one second before the server's cursor (it skips lines at or before its start time). If
 *   the first `hello` fails, it starts from the reader's own cursor, the newest line it stored, kept in `VRCXStorage`,
 *   so the game log is read while the server is down. The reader drains that first pass itself, since upstream's
 *   start-up drain needs the database; upstream's own `Get()` calls are then answered from what it read.
 * - **Watermark.** Lines at or before the newest line already forwarded are not stored again: `Get()` returns live lines
 *   too, and a renderer reload gets back every line since the last drain. The mark passes a line only once the outbox
 *   holds it, so a failed append is tried again at the next tick, and a restart reads the line again. In the mark's
 *   second it counts each line's copies, as the server's cursor does: a line logged twice in one second is two lines,
 *   and a read is matched copy by copy. It never moves to a time more than {@link FUTURE_TOLERANCE_MS} past this
 *   device's clock: on the night clocks go back, LogWatcher stamps the first run of the repeated hour an hour ahead
 *   (.NET reads the ambiguous local time as standard time), and the mark would then pass over the second run. If the
 *   clock itself goes back below the mark, the mark is brought back to it.
 * - **Reconcile.** When the server is reached after a start without it, the log is read again from the server's cursor
 *   only if that cursor is older than the oldest line the outbox holds; the lines missing are put ahead of the unsent
 *   events. Nothing stored is discarded.
 * - **Replay.** After an overflow or a `restart`, the sender starts a new stream and asks for the log from the server's
 *   cursor. `SetDateTill` and `Reset()` read every log file written since, so the replay crosses files; the lines newer
 *   than any upstream has seen are passed to it too, since the first pass after `Reset()` fills only `Get()`'s list.
 * - **Game state.** Sampled each second, from start-up and before sign-in; a change is a `state` event with this device's
 *   time.
 */
import { isForwardedType } from '../../shared/protocol/game-log-types.ts';
import type { DeviceHelloReplyType } from '../../shared/protocol/device.ts';
import { loadIdentity, type IdentityStorage } from './identity.ts';
import { openOutbox, type Outbox, type OutboxFiles, type UnnumberedEvent } from './outbox.ts';
import {
    createDeviceSender,
    type DeviceSender,
    type DeviceTransport,
    type GameState,
    type HelloContext
} from './sender.ts';

/**
 * The device channel's ends in the main process, as the preload exposes them
 * on `window.vrcxDesktopAgent`: the outbox files and the routes, each a
 * request the main process makes with this desktop's bearer session.
 */
export type DesktopDeviceAgent = {
    outboxRead: OutboxFiles['read'];
    outboxAppend: OutboxFiles['append'];
    outboxTrim: OutboxFiles['trim'];
    deviceHello: DeviceTransport['hello'];
    deviceEvents: DeviceTransport['events'];
};

/** The native calls the reader wraps, as `InteropApi.LogWatcher` answers them. */
export type NativeLogWatcher = {
    Get(): Promise<string[][]>;
    GetLogLines(): Promise<string[]>;
    SetDateTill(date: string): Promise<unknown>;
    Reset(): Promise<unknown>;
    GetNotificationLog(since: string): Promise<string[][]>;
};

export type GameStateSource = {
    IsGameRunning(): Promise<boolean> | boolean;
    IsSteamVRRunning(): Promise<boolean> | boolean;
};

/** After `SetDateTill` or `Reset()`, the wait for the watcher thread's own pass: two of its one-second periods. */
export const READ_PASS_WAIT_MS = 2000;
/** What `Get()` hands upstream at once, as the native call does. */
const GET_BATCH = 1000;
/** Lines kept for upstream's start-up drain, which may never come while the server is down. */
const START_BUFFER_MAX = 20_000;
/** Live lines kept for upstream while it is signed out; it takes them at sign-in, as it would from the native queue. */
const LIVE_BUFFER_MAX = 10_000;
/** How many copied `event` lines the reader remembers, so upstream's row for one is not forwarded as a second line. */
const COPIED_EVENTS_MAX = 1000;
const eventKey = (at: string, text: string) => JSON.stringify([at, text]);
const CURSORS_KEY = 'VRCX_DeviceReaderCursors';

/**
 * The newest second stored, how many copies of each line in it, and a bounded
 * history of earlier seconds: enough to tell a live line that arrived out of
 * time order (earlier than the newest stored line) from one already stored.
 * Times before `floor` are taken as stored; at or after it and before `at`, a
 * line absent from `below` has no copies stored yet.
 */
type Mark = {
    at: number;
    keys: Map<string, number>;
    below: Map<number, Map<string, number>>;
    belowKeys: number;
    floor: number;
};

/** How far past this device's clock a line's time may be and still move the mark. */
export const FUTURE_TOLERANCE_MS = 5 * 60_000;
/** How far behind the newest stored line the mark remembers what was stored. */
export const HISTORY_WINDOW_MS = 5 * 60_000;
/** Upper bounds on the history kept, so a busy log cannot grow it without end. */
const HISTORY_MAX_KEYS = 5000;
const HISTORY_MAX_BUCKETS = 10_000;

/** A line's time in ms; LogWatcher writes UTC with a `Z`, and a time without a zone is read as UTC too. */
export function lineTime(value: string): number {
    const zoned = /(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`;
    return Date.parse(zoned);
}

const isItem = (item: unknown): item is string[] =>
    Array.isArray(item) && item.length >= 3 && item.every((part) => typeof part === 'string');

/** How many copies of a line the mark holds: every one when it is older than the remembered window. */
function storedCopies(mark: Mark, time: number, key: string): number {
    if (time < mark.floor) {
        return Number.POSITIVE_INFINITY;
    }
    if (time < mark.at) {
        return mark.below.get(time)?.get(key) ?? 0;
    }
    return time === mark.at ? (mark.keys.get(key) ?? 0) : 0;
}

/**
 * Whether the mark already covers a line: older than the remembered window, or,
 * in its window, the `nth` copy of a line it holds at least `nth` copies of.
 */
function covers(mark: Mark, time: number, key: string, nth = 1): boolean {
    return storedCopies(mark, time, key) >= nth;
}

/**
 * Drops history older than the window (`at - HISTORY_WINDOW_MS`) or past the
 * caps, raising `floor` over what was dropped. A legacy cursor starts with a
 * `floor` at its `at`, which this never lowers.
 */
function pruneBelow(mark: Mark) {
    const cutoff = Number.isFinite(mark.at) ? mark.at - HISTORY_WINDOW_MS : Number.NEGATIVE_INFINITY;
    let floor = Math.max(mark.floor, cutoff);
    for (const [time, bucket] of mark.below) {
        if (time < floor) {
            mark.below.delete(time);
            mark.belowKeys -= bucket.size;
        }
    }
    if (mark.belowKeys > HISTORY_MAX_KEYS || mark.below.size > HISTORY_MAX_BUCKETS) {
        const times = [...mark.below.keys()].toSorted((a, b) => a - b);
        let keys = mark.belowKeys;
        for (const time of times) {
            if (keys <= HISTORY_MAX_KEYS && mark.below.size <= HISTORY_MAX_BUCKETS) {
                break;
            }
            const bucket = mark.below.get(time);
            mark.below.delete(time);
            keys -= bucket.size;
            floor = Math.max(floor, time + 1);
        }
        mark.belowKeys = keys;
    }
    mark.floor = floor;
}

const emptyMark = (): Mark => ({
    at: Number.NEGATIVE_INFINITY,
    keys: new Map(),
    below: new Map(),
    belowKeys: 0,
    floor: Number.NEGATIVE_INFINITY
});

/**
 * Moves the mark past one more copy of a line. Lines sharing a second are told
 * apart by their content, and copies of one line by their count. A line earlier
 * than the newest stored one, within the remembered window, is recorded in its
 * own second so it is stored once and not again when read later. A line more
 * than {@link FUTURE_TOLERANCE_MS} past `limit`'s clock moves nothing.
 */
function advance(mark: Mark, time: number, key: string, limit = Number.POSITIVE_INFINITY): boolean {
    if (Number.isNaN(time) || time < mark.floor || time > limit) {
        return false;
    }
    if (time > mark.at) {
        if (Number.isFinite(mark.at) && mark.at >= mark.floor && mark.keys.size > 0) {
            mark.below.set(mark.at, mark.keys);
            mark.belowKeys += mark.keys.size;
        }
        mark.at = time;
        mark.keys = new Map([[key, 1]]);
        pruneBelow(mark);
        return true;
    }
    if (time === mark.at) {
        mark.keys.set(key, (mark.keys.get(key) ?? 0) + 1);
        return true;
    }
    let bucket = mark.below.get(time);
    if (bucket === undefined) {
        bucket = new Map();
        mark.below.set(time, bucket);
    }
    if (!bucket.has(key)) {
        mark.belowKeys += 1;
    }
    bucket.set(key, (bucket.get(key) ?? 0) + 1);
    if (mark.belowKeys > HISTORY_MAX_KEYS || mark.below.size > HISTORY_MAX_BUCKETS) {
        pruneBelow(mark);
    }
    return true;
}

/**
 * Numbers the copies of each line in one read, so the nth copy is matched
 * with the mark's nth. Lines arrive in time order, so only the latest second's
 * counts are kept.
 */
function copyCounter(): (time: number, key: string) => number {
    let at = Number.NaN;
    let counts = new Map<string, number>();
    return (time, key) => {
        if (time !== at) {
            at = time;
            counts = new Map();
        }
        const nth = (counts.get(key) ?? 0) + 1;
        counts.set(key, nth);
        return nth;
    };
}

/** Appends to a bounded buffer, dropping its oldest entries. */
function keepFor<T>(buffer: T[], items: T[], max: number): T[] {
    const kept = buffer.concat(items);
    return kept.length > max ? kept.slice(kept.length - max) : kept;
}

/** Lines kept as stored too far ahead of the clock to move the mark: an hour of a busy log. */
const AHEAD_MAX = 5000;

function countCopies(keys: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const key of keys) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
}
/**
 * Combines two marks' records of what was stored, keeping the larger copy
 * count for each line: the cursor and the outbox mostly hold the same lines.
 * `floor` is the higher of the two (either one having no history for times
 * before its own). Returns whether the second mark added anything.
 */
function mergeMarks(base: Mark, extra: Mark): { mark: Mark; changed: boolean } {
    const at = Math.max(base.at, extra.at);
    const floor = Math.max(base.floor, extra.floor);
    const keys = new Map<string, number>();
    const below = new Map<number, Map<string, number>>();
    let belowKeys = 0;
    let changed = false;

    function addCopies(bucket: Map<string, number>, time: number | null, isExtra: boolean) {
        if (time === null) {
            for (const [key, copies] of bucket) {
                const current = keys.get(key) ?? 0;
                if (copies > current) {
                    keys.set(key, copies);
                    if (isExtra) changed = true;
                }
            }
            return;
        }
        if (time < floor) {
            return;
        }
        let target = below.get(time);
        if (target === undefined) {
            target = new Map();
            below.set(time, target);
        }
        for (const [key, copies] of bucket) {
            const current = target.get(key) ?? 0;
            if (copies > current) {
                if (current === 0) {
                    belowKeys += 1;
                }
                target.set(key, copies);
                if (isExtra) changed = true;
            }
        }
    }

    for (const [source, isExtra] of [
        [base, false],
        [extra, true]
    ] as const) {
        if (Number.isFinite(source.at)) {
            if (source.at === at) {
                addCopies(source.keys, null, isExtra);
            } else {
                addCopies(source.keys, source.at, isExtra);
            }
        }
        for (const [time, bucket] of source.below) {
            addCopies(bucket, time === at ? null : time, isExtra);
        }
    }
    if (extra.at > base.at) {
        changed = true;
    }
    const merged: Mark = { at, keys, below, belowKeys, floor };
    pruneBelow(merged);
    return { mark: merged, changed };
}

const secondBefore = (time: number) => new Date(time - 1000).toISOString();

export type ReaderOptions = {
    native: NativeLogWatcher;
    game: GameStateSource;
    outbox: Outbox;
    /** Machine-local storage for the reader's own cursor, per server. */
    storage: IdentityStorage;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    log?: (message: string, detail?: unknown) => void;
};

export type DeviceReader = ReturnType<typeof createDeviceReader>;

export function createDeviceReader(options: ReaderOptions) {
    const { native, game, outbox, storage } = options;
    const now = options.now ?? (() => new Date());
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const log = options.log ?? (() => undefined);

    let sender: Pick<DeviceSender, 'append' | 'gameStateChanged'> | null = null;
    let state: GameState = { gameRunning: false, steamVRRunning: false };
    let seat = false;
    let mark = emptyMark();
    let markSaved = true;
    const notificationMark = emptyMark();
    /** How the log was started: null until the first `hello` answers or fails. */
    let starting: Promise<void> | null = null;
    let started = false;
    const { promise: startedSignal, resolve: resolveStarted } = Promise.withResolvers<void>();
    /**
     * Started without the server: the time before which the server may lack
     * lines, until a reconcile has stored them. Kept with the cursor, so a
     * close or a crash before then still reconciles at the next start.
     */
    let gapBound: number | null = null;
    /** The first pass's lines, kept for upstream's start-up `Get()`. */
    let startBuffer: string[][] = [];
    /** The date upstream asked its start-up read from: it already has every line at or before it. */
    let upstreamSince = Number.NEGATIVE_INFINITY;
    /** Upstream's start-up drain found nothing because the log could not be started; later first passes go live. */
    let upstreamGaveUp = false;
    /** Live lines for upstream, as JSON strings. */
    let liveBuffer: string[] = [];
    /**
     * Lines read and not yet stored, oldest first. The mark moves past a line
     * only once the outbox holds it, so a failed append leaves the line here
     * for the next tick, and a restart reads it again from the log.
     */
    let unstored: { item: string[]; key: string; time: number; replay: boolean }[] = [];
    /** How many copies of each line wait in `unstored`. */
    const unstoredKeys = new Map<string, number>();
    /**
     * Lines stored with a time too far ahead of this device's clock to move
     * the mark (the night clocks go back), each with its time and copies, so
     * they are still not stored twice. Kept with the cursor; dropped once the
     * mark passes them.
     */
    let ahead = new Map<string, { at: number; copies: number }>();
    /** The copies of each line read from `Get()` since its last fresh pass, and from the live queue. */
    let getCopies = copyCounter();
    const liveCopies = copyCounter();

    const futureLimit = () => now().getTime() + FUTURE_TOLERANCE_MS;

    /** A mark ahead of this device's clock is from before the clock went back: it is brought back to now. */
    function clampMark(target: Mark): boolean {
        const nowMs = now().getTime();
        if (target.at > nowMs + FUTURE_TOLERANCE_MS) {
            target.at = nowMs;
            target.keys = new Map();
            target.below.clear();
            target.belowKeys = 0;
            // Times before the new mark are covered, as before history was kept.
            target.floor = nowMs;
            return true;
        }
        return false;
    }

    function clampMarks() {
        if (clampMark(mark)) {
            markSaved = false;
        }
        clampMark(notificationMark);
    }

    /** How many copies of a line are stored: by the mark, or among the lines too far ahead for it. */
    const knownCopies = (time: number, key: string) => storedCopies(mark, time, key) + (ahead.get(key)?.copies ?? 0);

    /** Records one more stored copy of a line. */
    function markStored(time: number, key: string) {
        if (Number.isNaN(time) || time < mark.floor) {
            return;
        }
        if (time > futureLimit()) {
            const held = ahead.get(key);
            ahead.set(key, { at: time, copies: (held?.copies ?? 0) + 1 });
            if (ahead.size > AHEAD_MAX) {
                ahead.delete(ahead.keys().next().value);
            }
            markSaved = false;
            return;
        }
        if (advance(mark, time, key)) {
            markSaved = false;
        }
    }

    // One reading of the log at a time: a start, a replay, a reconcile or a drain.
    let chain: Promise<unknown> = Promise.resolve();
    function locked<T>(task: () => Promise<T>): Promise<T> {
        const next = chain.then(task, task);
        chain = next.catch(() => undefined);
        return next;
    }

    async function append(event: UnnumberedEvent) {
        if (sender === null) {
            throw new Error('The device reader has no sender');
        }
        await sender.append(event);
    }

    /** The `event` lines copied lately, by time and text: upstream writes a row for each, which is not sent again. */
    const copiedEvents = new Set<string>();

    async function copy(item: string[], replay: boolean) {
        if (isForwardedType(item[2])) {
            await append({ kind: 'log', replay, item });
            if (item[2] === 'event') {
                copiedEvents.add(eventKey(item[1], item[3] ?? ''));
                if (copiedEvents.size > COPIED_EVENTS_MAX) {
                    copiedEvents.delete(copiedEvents.values().next().value);
                }
            }
        }
    }

    /**
     * Game-state changes not yet stored, oldest first. A state event cannot be
     * read again from the log, so a failed append keeps it, with its own
     * time, for the next tick.
     */
    const unstoredStates: UnnumberedEvent[] = [];

    async function storeStates() {
        let stored = false;
        try {
            while (unstoredStates.length > 0) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- stored in the order they happened
                await append(unstoredStates[0]);
                unstoredStates.shift();
                stored = true;
            }
        } catch (err) {
            log('device reader: game state not stored yet, trying again at the next tick', err);
        }
        if (stored) {
            sender?.gameStateChanged();
        }
    }

    /** Whether the `nth` copy of a line in its read is stored already, or waits to be. */
    const seen = (time: number, key: string, nth: number) =>
        knownCopies(time, key) + (unstoredKeys.get(key) ?? 0) >= nth;

    function queueLine(item: string[], key: string, time: number, replay: boolean) {
        unstored.push({ item, key, time, replay });
        unstoredKeys.set(key, (unstoredKeys.get(key) ?? 0) + 1);
    }

    function dropUnstoredKey(key: string) {
        const left = (unstoredKeys.get(key) ?? 1) - 1;
        if (left <= 0) {
            unstoredKeys.delete(key);
        } else {
            unstoredKeys.set(key, left);
        }
    }

    function forgetUnstored() {
        unstored = [];
        unstoredKeys.clear();
    }

    /**
     * Stores the waiting lines in order, moving the mark past each once it is
     * stored. A game-state change still waiting goes first; while it cannot be
     * stored, neither can the lines, or a stop would land after the next
     * play's lines.
     */
    async function storeUnstored() {
        await storeStates();
        if (unstoredStates.length > 0) {
            throw new Error('A game-state change is not stored yet');
        }
        while (unstored.length > 0) {
            const next = unstored[0];
            // oxlint-disable-next-line eslint/no-await-in-loop -- lines are stored in the order they were read
            await copy(next.item, next.replay);
            unstored.shift();
            dropUnstoredKey(next.key);
            markStored(next.time, next.key);
        }
    }

    /** Queues the lines not seen before, to be stored in order. */
    function takeNew(items: string[][], replay: boolean) {
        clampMarks();
        for (const item of items) {
            if (!isItem(item)) {
                continue;
            }
            const key = JSON.stringify(item);
            const time = lineTime(item[1]);
            const nth = getCopies(time, key);
            // A gap still to reconcile is stored ahead of what is waiting, not after it.
            if (seen(time, key, nth) || (gapBound !== null && time <= gapBound && isForwardedType(item[2]))) {
                continue;
            }
            queueLine(item, key, time, replay);
        }
    }

    async function drainGet(): Promise<string[][]> {
        const all: string[][] = [];
        for (;;) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- each call takes the next part of the list
            const items = (await native.Get()) ?? [];
            if (items.length === 0) {
                return all;
            }
            all.push(...items);
        }
    }

    /** A first pass's lines, for upstream: its start-up drain, or the live lines once that drain has been. */
    function forUpstream(items: string[][]) {
        if (upstreamGaveUp) {
            liveBuffer = keepFor(
                liveBuffer,
                items.filter((item) => isItem(item) && newerThanUpstream(item)).map((item) => JSON.stringify(item)),
                LIVE_BUFFER_MAX
            );
        } else {
            startBuffer = keepFor(startBuffer, items, START_BUFFER_MAX);
        }
    }

    const newerThanUpstream = (item: string[]) => !(lineTime(item[1]) <= upstreamSince);

    /** Starts LogWatcher at a time and reads its first pass. */
    async function startAt(from: number) {
        getCopies = copyCounter();
        await native.SetDateTill(secondBefore(from));
        await sleep(READ_PASS_WAIT_MS);
        const items = await drainGet();
        takeNew(items, true);
        await storeUnstored();
        forUpstream(items);
    }

    function markStarted() {
        started = true;
        resolveStarted();
    }

    /** Upstream's calls must not wait on a start that failed; the next `hello` tries again. */
    function startFailed(err: unknown) {
        starting = null;
        log('device reader: the game log could not be started', err);
        resolveStarted();
    }

    async function startOffline() {
        const from = Number.isFinite(mark.at) ? mark.at : now().getTime();
        const oldest = outbox.oldestLogEvent();
        const oldestAt = oldest?.kind === 'log' ? lineTime(oldest.item[1]) : Number.POSITIVE_INFINITY;
        // Stored before anything is read: from here until a reconcile, the server may lack lines before it.
        gapBound = Math.min(from, oldestAt, gapBound ?? Number.POSITIVE_INFINITY);
        await saveCursor(true);
        log(`device reader: server not reached, reading the game log from ${new Date(from).toISOString()}`);
        await locked(() => startAt(from));
        markStarted();
    }

    /** Reads the log again from `from`, after the native list is emptied and refilled. */
    async function rereadFrom(from: number): Promise<string[][]> {
        getCopies = copyCounter();
        await native.SetDateTill(secondBefore(from));
        await native.Reset();
        // Reset() only sets a flag; the watcher thread's next pass does it.
        await sleep(READ_PASS_WAIT_MS);
        return drainGet();
    }

    /** The lines upstream has not seen: the first pass after `Reset()` never reaches the live queue. */
    function passOnNewer(item: string[], key: string, time: number, nth: number) {
        if (knownCopies(time, key) < nth) {
            markStored(time, key);
            if (started) {
                liveBuffer = keepFor(liveBuffer, [key], LIVE_BUFFER_MAX);
            }
        }
    }

    /**
     * The sender's replay into a new stream: every line from the cursor, in
     * every log file written since, whether or not it was sent before.
     */
    function replayFromCursor(cursor: string): Promise<{ newestAt: string | null }> {
        const replay = locked(async () => {
            let newest = Number.NEGATIVE_INFINITY;
            // The replay reads every line from the cursor, those still waiting to be stored too.
            forgetUnstored();
            clampMarks();
            const items = await rereadFrom(Date.parse(cursor));
            if (!started) {
                // A start: upstream's start-up drain gets the whole first pass, as it would from the native object.
                startBuffer = [];
                forUpstream(items);
            }
            for (const item of items) {
                if (!isItem(item)) {
                    continue;
                }
                const time = lineTime(item[1]);
                const key = JSON.stringify(item);
                const nth = getCopies(time, key);
                if (isForwardedType(item[2])) {
                    newest = Math.max(newest, time);
                    // oxlint-disable-next-line eslint/no-await-in-loop -- lines are stored in the order they were read
                    await copy(item, true);
                }
                // Marked only once stored: a replay that fails here is read again whole.
                passOnNewer(item, key, time, nth);
            }
            return { newestAt: Number.isFinite(newest) ? new Date(newest).toISOString() : null };
        });
        // A replay that starts the log and fails must not leave upstream waiting.
        return replay.catch((err) => {
            if (!started) {
                startFailed(err);
            }
            throw err;
        });
    }

    /**
     * After a start without the server: a gap exists only if the server's
     * cursor is older than the oldest line the outbox holds, or than where
     * LogWatcher started when it holds none.
     */
    async function reconcile(context: HelloContext) {
        const cursor = Date.parse(context.reply.cursor);
        // The bound fixed at the offline start, not the outbox's oldest line now, which a stored gap would move.
        const bound = gapBound;
        if (!(cursor < bound)) {
            await clearGap();
            return;
        }
        log(`device reader: reading the game log the server lacks, from ${context.reply.cursor}`);
        const gap = await locked(async () => {
            // Lines read before and still waiting go first, so the mark covers what is stored.
            await storeUnstored();
            clampMarks();
            // Copies of each line the outbox holds: a line logged twice in a second is two lines.
            const stored = new Map<string, number>();
            for (const event of outbox.peek(Number.MAX_SAFE_INTEGER)) {
                if (event.kind === 'log') {
                    const key = JSON.stringify(event.item);
                    stored.set(key, (stored.get(key) ?? 0) + 1);
                }
            }
            const missing: string[][] = [];
            for (const item of await rereadFrom(cursor)) {
                if (!isItem(item)) {
                    continue;
                }
                const key = JSON.stringify(item);
                const time = lineTime(item[1]);
                const nth = getCopies(time, key);
                // Before the bound first: with no stored cursor, every line is newer than the mark.
                if (time <= bound && isForwardedType(item[2])) {
                    if ((stored.get(key) ?? 0) < nth) {
                        missing.push(item);
                        passOnNewer(item, key, time, nth);
                    }
                } else if (knownCopies(time, key) < nth) {
                    // Newer than anything read before: a live line the first pass kept from the queue.
                    // oxlint-disable-next-line eslint/no-await-in-loop -- lines are stored in the order they were read
                    await copy(item, true);
                    passOnNewer(item, key, time, nth);
                }
            }
            return missing;
        });
        // Every part of the gap is stored before the bound is forgotten.
        await context.insertAhead(gap.map((item) => ({ kind: 'log', replay: true, item })));
        await clearGap();
    }

    async function clearGap() {
        if (gapBound !== null) {
            gapBound = null;
            await saveCursor(true);
        }
    }

    async function afterHello(context: HelloContext) {
        // An offline start still reading finishes first; one that failed has cleared `starting`.
        await starting;
        if (!started) {
            if (!context.replayed) {
                starting = locked(() => startAt(Date.parse(context.reply.cursor)));
                try {
                    await starting;
                } catch (err) {
                    startFailed(err);
                    throw err;
                }
            }
            markStarted();
        }
        if (context.replayed) {
            // The replay read everything from the server's cursor: no gap is left.
            await clearGap();
        } else if (gapBound !== null) {
            await reconcile(context);
        }
    }

    function onHelloFailed() {
        if (starting === null && !started) {
            starting = startOffline().catch(startFailed);
        }
    }

    async function readGameState(): Promise<GameState> {
        return {
            gameRunning: Boolean(await game.IsGameRunning()),
            steamVRRunning: Boolean(await game.IsSteamVRRunning())
        };
    }

    async function loadCursor() {
        try {
            const stored = JSON.parse(String((await storage.Get(CURSORS_KEY)) || '{}'))?.[outbox.key];
            // An outbox with no stream is new: what it once held is gone, so nothing counts as forwarded.
            if (outbox.stream() === null) {
                return;
            }
            const at = typeof stored?.at === 'string' ? Date.parse(stored.at) : Number.NaN;
            if (!Number.isNaN(at) && Array.isArray(stored.keys)) {
                // A line is listed once per copy.
                const keys = countCopies(stored.keys.filter((key: unknown) => typeof key === 'string'));
                const below = new Map<number, Map<string, number>>();
                let belowKeys = 0;
                if (Array.isArray(stored.below)) {
                    for (const entry of stored.below) {
                        if (!Array.isArray(entry) || !Number.isFinite(entry[0]) || !Array.isArray(entry[1])) {
                            continue;
                        }
                        const time = entry[0];
                        const counts = new Map<string, number>();
                        for (const pair of entry[1]) {
                            if (
                                Array.isArray(pair) &&
                                typeof pair[0] === 'string' &&
                                Number.isInteger(pair[1]) &&
                                pair[1] > 0
                            ) {
                                counts.set(pair[0], pair[1]);
                            }
                        }
                        if (counts.size > 0 && time < at) {
                            below.set(time, counts);
                            belowKeys += counts.size;
                        }
                    }
                }
                // An older cursor has only `at` and `keys`: every time before `at` stays covered. A new one
                // records its floor, even when its history holds nothing yet.
                const storedFloor = typeof stored.floor === 'string' ? Date.parse(stored.floor) : Number.NaN;
                const floor = !Number.isNaN(storedFloor) ? storedFloor : at;
                mark = { at, keys, below, belowKeys, floor };
            }
            if (Array.isArray(stored?.ahead)) {
                ahead = new Map(
                    stored.ahead
                        .filter(
                            (entry: unknown): entry is [string, number, number] =>
                                Array.isArray(entry) &&
                                typeof entry[0] === 'string' &&
                                Number.isFinite(entry[1]) &&
                                Number.isInteger(entry[2]) &&
                                entry[2] > 0
                        )
                        .map(([key, entryAt, copies]) => [key, { at: entryAt, copies }])
                );
            }
            const bound = typeof stored?.gapBound === 'string' ? Date.parse(stored.gapBound) : Number.NaN;
            gapBound = Number.isNaN(bound) ? null : bound;
        } catch {
            mark = emptyMark();
        }
        // The cursor is saved at the end of a tick, the lines when they are read: after a crash between the two,
        // what the outbox holds is the record of what was stored, and is not stored again. Copies are counted
        // the outbox's way and the cursor's, and the larger kept: the two mostly hold the same lines.
        const fromOutbox = emptyMark();
        const aheadInOutbox = new Map<string, { at: number; copies: number }>();
        const limit = futureLimit();
        for (const event of outbox.peek(Number.MAX_SAFE_INTEGER)) {
            if (event.kind !== 'log') {
                continue;
            }
            const time = lineTime(event.item[1]);
            const key = JSON.stringify(event.item);
            if (time > limit) {
                aheadInOutbox.set(key, { at: time, copies: (aheadInOutbox.get(key)?.copies ?? 0) + 1 });
            } else {
                advance(fromOutbox, time, key);
            }
        }
        for (const [key, entry] of aheadInOutbox) {
            if (entry.copies > (ahead.get(key)?.copies ?? 0)) {
                ahead.set(key, entry);
                markSaved = false;
            }
        }
        if (Number.isFinite(fromOutbox.at)) {
            const merged = mergeMarks(mark, fromOutbox);
            mark = merged.mark;
            if (merged.changed) {
                markSaved = false;
            }
        }
    }

    async function writeCursor() {
        let all: Record<string, unknown> = {};
        try {
            all = JSON.parse(String((await storage.Get(CURSORS_KEY)) || '{}')) ?? {};
        } catch {
            all = {};
        }
        for (const [key, entry] of ahead) {
            if (entry.at < mark.at) {
                ahead.delete(key);
            }
        }
        all[outbox.key] = {
            at: Number.isFinite(mark.at) ? new Date(mark.at).toISOString() : null,
            keys: [...mark.keys].flatMap(([key, copies]) => Array.from({ length: copies }, () => key)),
            ...(Number.isFinite(mark.floor) ? { floor: new Date(mark.floor).toISOString() } : {}),
            ...(mark.below.size === 0
                ? {}
                : {
                      below: [...mark.below].toSorted(([a], [b]) => a - b).map(([time, counts]) => [time, [...counts]])
                  }),
            ...(ahead.size === 0 ? {} : { ahead: [...ahead].map(([key, entry]) => [key, entry.at, entry.copies]) }),
            ...(gapBound === null ? {} : { gapBound: new Date(gapBound).toISOString() })
        };
        await storage.Set(CURSORS_KEY, JSON.stringify(all));
    }

    // Writes one at a time, each reading the others' servers afresh.
    let saving: Promise<unknown> = Promise.resolve();
    function saveCursor(force = false): Promise<void> {
        if (!force && markSaved) {
            return saving.then(() => undefined);
        }
        markSaved = true;
        const next = saving.then(writeCursor, writeCursor);
        saving = next.catch(() => undefined);
        return next;
    }

    /** The live queue: every line LogWatcher read after its first pass. */
    async function drainLive() {
        const lines = (await native.GetLogLines()) ?? [];
        clampMarks();
        for (const line of lines) {
            let item: unknown;
            try {
                item = JSON.parse(line);
            } catch {
                item = null;
            }
            if (!isItem(item)) {
                liveBuffer = keepFor(liveBuffer, [line], LIVE_BUFFER_MAX);
                continue;
            }
            // Keyed as the other paths key a line: .NET's JSON escapes characters differently.
            const key = JSON.stringify(item);
            const time = lineTime(item[1]);
            // Already taken from Get(), which every line after the first pass also reaches.
            if (seen(time, key, liveCopies(time, key))) {
                continue;
            }
            liveBuffer = keepFor(liveBuffer, [line], LIVE_BUFFER_MAX);
            queueLine(item, key, time, false);
        }
        await storeQueuedOrWait();
    }

    /** A failed append leaves the lines waiting for the next tick; upstream still gets them now. */
    async function storeQueuedOrWait() {
        try {
            await storeUnstored();
        } catch (err) {
            log('device reader: lines not stored yet, trying again at the next tick', err);
        }
    }

    return {
        /** Whether an `event` line with this time and text was copied to the outbox lately. */
        copiedEvent(at: string, text: string): boolean {
            return copiedEvents.has(eventKey(at, text));
        },
        attach(next: Pick<DeviceSender, 'append' | 'gameStateChanged'>) {
            sender = next;
        },
        /** Reads the stored cursor and the game state, so the first `hello` reports it. */
        async prepare() {
            await loadCursor();
            state = await readGameState();
        },
        // The sender's hooks.
        replayFromCursor,
        afterHello,
        onHelloFailed,
        onHello: (reply: DeviceHelloReplyType) => {
            seat = reply.seat;
        },
        gameState: (): GameState => ({ ...state }),
        holdsSeat: () => seat,
        started: () => startedSignal,

        /**
         * One tick of the desktop's loop: samples the game state, storing a
         * change, and drains the live queue. Runs signed in or not.
         */
        async tick(): Promise<GameState> {
            const next = await readGameState();
            if (next.gameRunning !== state.gameRunning || next.steamVRRunning !== state.steamVRRunning) {
                state = next;
                unstoredStates.push({ kind: 'state', at: now().toISOString(), initial: false, ...next });
            }
            await storeStates();
            if (started) {
                await locked(drainLive);
            }
            await saveCursor();
            return { ...state };
        },

        // `window.LogWatcher`, as upstream calls it.
        /**
         * The log starts from the server's cursor, not `date`; upstream's date
         * only drops the start-up lines it already has. Resolves once the log
         * is started, or its start has failed.
         */
        async SetDateTill(date: string) {
            const since = lineTime(String(date));
            if (!Number.isNaN(since)) {
                upstreamSince = since;
            }
            await startedSignal;
        },
        async Get(): Promise<string[][]> {
            await startedSignal;
            if (!started) {
                // Nothing read yet: upstream's drain ends, and the first pass reaches it as live lines.
                upstreamGaveUp = true;
                return [];
            }
            while (startBuffer.length > 0) {
                const part = startBuffer.splice(0, GET_BATCH).filter(newerThanUpstream);
                if (part.length > 0) {
                    return part;
                }
            }
            return locked(async () => {
                const items = (await native.Get()) ?? [];
                takeNew(items, true);
                await storeQueuedOrWait();
                return items;
            });
        },
        /** The live lines read since the last call, minus those already taken from `Get()`. */
        async GetLogLines(): Promise<string[]> {
            return liveBuffer.splice(0);
        },
        async Reset() {
            await locked(async () => {
                await native.Reset();
            });
        },
        async GetNotificationLog(since: string): Promise<string[][]> {
            const items = (await native.GetNotificationLog(since)) ?? [];
            clampMark(notificationMark);
            // Each call reads every line since `since` again: copies are counted afresh.
            const nthOf = copyCounter();
            for (const item of items) {
                if (!isItem(item)) {
                    continue;
                }
                const key = JSON.stringify(item);
                const time = lineTime(item[1]);
                if (covers(notificationMark, time, key, nthOf(time, key))) {
                    continue;
                }
                try {
                    // oxlint-disable-next-line eslint/no-await-in-loop -- stored in the order they were read
                    await append({ kind: 'notification-log', item });
                } catch (err) {
                    // Not marked: upstream's next call reads the line again, and it is stored then.
                    log('device reader: notification lines not stored yet, trying again at the next read', err);
                    break;
                }
                advance(notificationMark, time, key, futureLimit());
            }
            return items;
        }
    };
}

export type DeviceChannel = { reader: DeviceReader; sender: DeviceSender };

/**
 * Opens this server's outbox and identity, and starts the reader and the
 * sender together.
 */
export async function startDeviceChannel({
    agent,
    native,
    game,
    storage,
    log = (message, detail) => console.warn(message, detail ?? ''),
    now,
    sleep
}: {
    agent: DesktopDeviceAgent;
    native: NativeLogWatcher;
    game: GameStateSource;
    storage: IdentityStorage;
    log?: (message: string, detail?: unknown) => void;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
}): Promise<DeviceChannel> {
    const outbox = await openOutbox({
        read: () => agent.outboxRead(),
        append: (key, record, durable) => agent.outboxAppend(key, record, durable),
        trim: (key, seqs) => agent.outboxTrim(key, seqs)
    });
    const identity = await loadIdentity(storage, outbox.key);
    const reader = createDeviceReader({ native, game, outbox, storage, log, now, sleep });
    const sender = createDeviceSender({
        transport: { hello: (body) => agent.deviceHello(body), events: (body) => agent.deviceEvents(body) },
        outbox,
        identity,
        gameState: reader.gameState,
        replay: reader.replayFromCursor,
        afterHello: reader.afterHello,
        onHello: reader.onHello,
        onHelloFailed: reader.onHelloFailed,
        log
    });
    reader.attach(sender);
    await reader.prepare();
    sender.start();
    return { reader, sender };
}

let current: Promise<DeviceChannel | null> | null = null;

/** The running channel, or null when it is not installed or could not start. */
export function currentDeviceChannel(): Promise<DeviceChannel | null> | null {
    return current;
}

/**
 * Installs the reader as `window.LogWatcher`. Its calls wait for the channel
 * to start; if it cannot, they go to the native object, as before.
 */
export function installDeviceReader(deps: {
    agent: DesktopDeviceAgent;
    native: NativeLogWatcher;
    game: GameStateSource;
    storage: IdentityStorage;
}): NativeLogWatcher {
    const channel = startDeviceChannel(deps).catch((err) => {
        console.error('Device channel did not start; the game log stays on this desktop only', err);
        return null;
    });
    current = channel;
    const { native } = deps;
    return {
        Get: async () => ((await channel)?.reader ?? native).Get(),
        GetLogLines: async () => ((await channel)?.reader ?? native).GetLogLines(),
        SetDateTill: async (date) => ((await channel)?.reader ?? native).SetDateTill(date),
        Reset: async () => ((await channel)?.reader ?? native).Reset(),
        GetNotificationLog: async (since) => ((await channel)?.reader ?? native).GetNotificationLog(since)
    };
}
