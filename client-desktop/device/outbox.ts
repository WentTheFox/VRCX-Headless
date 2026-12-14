/**
 * The desktop's stored outbox for one server: the device-channel events it
 * has numbered and not yet seen acknowledged, kept on disk so that a game
 * start or stop, with its exact time, and a forwarded crash-relaunch line
 * survive a restart of the app or the machine. Log lines can be read again
 * from VRChat's log; those events cannot, so they are the _kept_ events.
 *
 * The bytes live in segment files the main process writes
 * (`src-electron/deviceOutbox.js`, one folder per server under VRCX's data
 * folder); this module decides what the records mean. A record is one of:
 *
 * - `s`: a new stream. Every earlier event is gone, except the kept ones it carries, which wait unnumbered until the log
 *   has been replayed after it.
 * - `e`: one numbered event of the current stream.
 * - `c`: a kept event that arrived while the carried ones wait; it waits too.
 * - `p`: the carried events, now numbered after the replay, in one line so they are placed exactly once.
 * - `g`: log lines read for a gap the server lacks, numbered from `after + 1` and put ahead of the unsent events, which
 *   move up by as many. A gap too large for one record is written as several sharing a `gap` id, all but the last
 *   marked `more`; nothing moves until the last is stored, so a crash between them leaves the outbox as it was. The
 *   segments holding them stay until every event they moved is acknowledged, so a reopen never reads those events with
 *   their old numbers.
 * - `d`: event `n` of the current stream is discarded: the server refused it permanently (a body too large, or an event
 *   outside the protocol) and it can never be delivered. The sender then starts a new stream, so a discarded kept event
 *   is not carried into it, and a crash before that new stream still leaves it gone.
 *
 * Files are never rewritten: a segment is deleted whole once it holds no
 * unacknowledged event and nothing still waiting. The newest segment with a
 * record stays, so the stream and its highest number outlive acknowledgement
 * and a restart never reuses a number the server has taken.
 */
import type { DeviceEventType } from '../../shared/protocol/device.ts';

export const OUTBOX_MAX_EVENTS = 100_000;

export const OUTBOX_MAX_BYTES = 50 * 1024 * 1024;

export type DeviceEvent = DeviceEventType;
type Unnumbered<T> = T extends unknown ? Omit<T, 'n'> : never;
export type UnnumberedEvent = Unnumbered<DeviceEvent>;

/** A stored event. `keep` marks a log line that cannot be read again (a forwarded crash-relaunch line). */
export type OutboxEntry = { event: DeviceEvent; keep: boolean };
export type CarriedEntry = { event: UnnumberedEvent; keep: boolean };

type StreamRecord = { t: 's'; s: string; carry: CarriedEntry[]; replay: boolean };
type EventRecord = { t: 'e'; s: string; e: DeviceEvent; k?: true };
type CarryRecord = { t: 'c'; s: string; e: UnnumberedEvent; k?: true };
type PlacedRecord = { t: 'p'; s: string; events: { e: DeviceEvent; k?: true }[] };
type GapRecord = {
    t: 'g';
    s: string;
    after: number;
    events: { e: DeviceEvent; k?: true }[];
    gap?: string;
    more?: true;
};
type DiscardRecord = { t: 'd'; s: string; n: number };
type OutboxRecord = StreamRecord | EventRecord | CarryRecord | PlacedRecord | GapRecord | DiscardRecord;

/** The main process's side (`vrcx-outbox-read`, `-append`, `-trim`). */
export type OutboxFiles = {
    /** Reads the current server's outbox; later appends go to a new segment. */
    read(): Promise<{ key: string; segments: { seq: number; bytes: number; records: unknown[]; skipped: number }[] }>;
    /**
     * Appends one record; a durable one is on disk when this resolves, or
     * `synced` is false when it reached the file but its fsync failed. A
     * rejection means the record did not reach the file.
     */
    append(key: string, record: unknown, durable: boolean): Promise<{ seq: number; bytes: number; synced?: false }>;
    trim(key: string, seqs: number[]): Promise<void>;
};

export type AppendResult = 'stored' | 'full';

export type Outbox = {
    /** The folder key of the server this outbox belongs to. */
    readonly key: string;
    /** The current stream, or null before the first one. */
    stream(): string | null;
    /** Starts the first stream of an outbox that has none. */
    useStream(stream: string): Promise<void>;
    /**
     * Stores a numbered event of the current stream. Kept events are on disk
     * when this resolves; others within about half a second. A replayable
     * event is refused with `full` when the caps are reached, except while
     * the log is replayed into a new stream.
     */
    append(event: DeviceEvent, options?: { keep?: boolean }): Promise<AppendResult>;
    /** Up to `maxEvents` unacknowledged events, oldest first. */
    peek(maxEvents: number): DeviceEvent[];
    /** Forgets events at or below `n` and deletes the segments that held only those. */
    ackThrough(n: number): Promise<void>;
    /** Discards event `n` without acknowledging it: the server refused it permanently. Durable. */
    discard(n: number): Promise<void>;
    /**
     * Discards every replayable event and moves the kept ones to `stream`,
     * where they wait for the replay of the log (`placeCarried`). `initial`
     * state events are not carried: the new stream gets its own.
     */
    dropReplayable(stream: string): Promise<void>;
    /** Adds a kept event to those waiting for the replay. */
    carry(event: UnnumberedEvent, options?: { keep?: boolean }): Promise<void>;
    /** Whether the current stream still waits for its replay. */
    replayPending(): boolean;
    /** The kept events waiting for the replay, in order. */
    carried(): CarriedEntry[];
    /** Ends the wait: the carried events, numbered by the caller, are stored after the replayed lines. */
    placeCarried(events: OutboxEntry[]): Promise<void>;
    /**
     * Puts `events`, numbered from `after + 1` by the caller, ahead of every
     * unacknowledged event, each of which moves up by `events.length`. Only
     * valid while nothing above `after` has been processed by the server.
     */
    insertAhead(after: number, events: OutboxEntry[], options?: { gap?: string; more?: boolean }): Promise<void>;
    /** Every kept event: those waiting for the replay, then unacknowledged ones. */
    nonReplayable(): CarriedEntry[];
    /** The highest number this stream has given an event, acknowledged or not; 0 for none. */
    highestN(): number;
    /** The oldest unacknowledged `log` event, or null. */
    oldestLogEvent(): DeviceEvent | null;
    /** `skipped` counts the lines found torn or damaged when the outbox was opened. */
    size(): { events: number; bytes: number; skipped: number };
};

const isKept = (entry: { event: { kind: string }; keep: boolean }) => entry.event.kind === 'state' || entry.keep;
const keepFlag = (keep: boolean): { k?: true } => (keep ? { k: true } : {});

type Segment = { seq: number; bytes: number; maxN: number; holdsCarry: boolean; holdsRecord: boolean };

export async function openOutbox(
    files: OutboxFiles,
    settings: { maxEvents?: number; maxBytes?: number; warn?: (message: string) => void } = {}
): Promise<Outbox> {
    const maxEvents = settings.maxEvents ?? OUTBOX_MAX_EVENTS;
    const maxBytes = settings.maxBytes ?? OUTBOX_MAX_BYTES;
    const warn = settings.warn ?? ((message: string) => console.warn(message));
    const { key, segments: stored } = await files.read();
    const skipped = stored.reduce((total, one) => total + one.skipped, 0);
    if (skipped > 0) {
        // A torn last line after a crash is expected; anything more means the files were damaged.
        warn(`device outbox ${key}: skipped ${skipped} damaged line${skipped === 1 ? '' : 's'}`);
    }

    let stream: string | null = null;
    let entries: OutboxEntry[] = [];
    let carry: CarriedEntry[] = [];
    let replay = false;
    let highest = 0;
    /**
     * The highest number of the last replay, its carried events included.
     * Until the server has acknowledged that far, the replayed backlog does
     * not count towards the caps: a log larger than them would otherwise
     * fill the outbox at the first live line, start a new stream and replay
     * again, for ever.
     */
    let backlogEnd = 0;
    let acked = 0;
    const segments = new Map<number, Segment>();

    function segment(seq: number): Segment {
        let found = segments.get(seq);
        if (!found) {
            found = { seq, bytes: 0, maxN: 0, holdsCarry: false, holdsRecord: false };
            segments.set(seq, found);
        }
        return found;
    }

    /** A new stream makes every earlier event and carried event obsolete, in its own segment too. */
    function forgetEarlierEvents() {
        for (const other of segments.values()) {
            other.maxN = 0;
            other.holdsCarry = false;
        }
    }

    function addEvent(seq: number, event: DeviceEvent, keep: boolean) {
        entries.push({ event, keep });
        highest = Math.max(highest, event.n);
        const into = segment(seq);
        into.maxN = Math.max(into.maxN, event.n);
    }

    /** The parts of a gap written so far; applied only with its last part. */
    let gapParts: { gap: string; after: number; events: GapRecord['events']; seqs: Set<number> } | null = null;

    const sameGap = (record: GapRecord) =>
        gapParts !== null && gapParts.gap === record.gap && gapParts.after === record.after;

    function gapPart(seq: number, record: GapRecord) {
        if (!sameGap(record)) {
            // Parts of an earlier attempt that never got its last part are dropped.
            gapParts = { gap: record.gap ?? '', after: record.after, events: [], seqs: new Set() };
        }
        gapParts.events.push(...record.events);
        gapParts.seqs.add(seq);
    }

    function lastGapPart(seq: number, record: GapRecord) {
        const parts = sameGap(record) ? gapParts : null;
        gapParts = null;
        insertGap(seq, { ...record, events: [...(parts?.events ?? []), ...record.events] });
        for (const partSeq of parts?.seqs ?? []) {
            const into = segment(partSeq);
            into.maxN = Math.max(into.maxN, highest);
        }
    }

    function insertGap(seq: number, record: GapRecord) {
        const { after } = record;
        const shift = record.events.length;
        const moved = (entry: OutboxEntry): OutboxEntry =>
            entry.event.n > after ? { event: { ...entry.event, n: entry.event.n + shift }, keep: entry.keep } : entry;
        const before = entries.filter((entry) => entry.event.n <= after);
        const later = entries.filter((entry) => entry.event.n > after).map(moved);
        entries = [
            ...before,
            ...record.events.map((placed) => ({ event: placed.e, keep: placed.k === true })),
            ...later
        ];
        for (const other of segments.values()) {
            if (other.maxN > after) {
                other.maxN += shift;
            }
        }
        if (backlogEnd > after) {
            backlogEnd += shift;
        }
        highest = highest > after ? highest + shift : Math.max(highest, after + shift);
        const into = segment(seq);
        into.maxN = Math.max(into.maxN, highest);
    }

    function apply(seq: number, record: OutboxRecord) {
        segment(seq).holdsRecord = true;
        if (record.t !== 'g') {
            // Parts of a gap followed by anything else were cut short by a crash: they never applied.
            gapParts = null;
        }
        if (record.t !== 's' && record.s !== stream) {
            // Only an `s` record changes the stream; a record of another is left from an old one.
            if (stream !== null) {
                return;
            }
            stream = record.s;
        }
        switch (record.t) {
            case 's':
                stream = record.s;
                entries = [];
                carry = record.carry.map((entry) => ({ event: entry.event, keep: entry.keep }));
                replay = record.replay;
                highest = 0;
                backlogEnd = 0;
                forgetEarlierEvents();
                segment(seq).holdsCarry = carry.length > 0 || replay;
                break;
            case 'e':
                addEvent(seq, record.e, record.k === true);
                break;
            case 'c':
                carry.push({ event: record.e, keep: record.k === true });
                segment(seq).holdsCarry = true;
                break;
            case 'p':
                carry = [];
                replay = false;
                for (const other of segments.values()) {
                    other.holdsCarry = false;
                }
                for (const placed of record.events) {
                    addEvent(seq, placed.e, placed.k === true);
                }
                backlogEnd = highest;
                break;
            case 'g':
                if (record.more === true) {
                    gapPart(seq, record);
                } else {
                    lastGapPart(seq, record);
                }
                break;
            case 'd':
                entries = entries.filter((entry) => entry.event.n !== record.n);
                break;
        }
    }

    // A record whose fsync failed is written again, marked `r: 1`, at the start of the next segment
    // (`src-electron/deviceOutbox.js`). The copy is kept only when the record before it is not the same one.
    let previous: string | null = null;
    for (const { seq, bytes, records } of stored) {
        segment(seq).bytes = bytes;
        for (const record of records) {
            if (!isRecord(record)) {
                continue;
            }
            const { r: copyMark, ...original } = record as OutboxRecord & { r?: unknown };
            const encoded = JSON.stringify(original);
            if (copyMark === 1 && encoded === previous) {
                continue;
            }
            previous = encoded;
            apply(seq, original);
        }
    }

    // Serialises writes, so records reach the files in the order they were made.
    let chain: Promise<unknown> = Promise.resolve();
    function serial<T>(task: () => Promise<T>): Promise<T> {
        const run = chain.then(task, task);
        chain = run.catch(() => undefined);
        return run;
    }

    async function write(record: OutboxRecord, durable: boolean) {
        const { seq, bytes } = await files.append(key, record, durable);
        segment(seq).bytes = bytes;
        apply(seq, record);
    }

    function totalBytes() {
        let total = 0;
        for (const one of segments.values()) {
            total += one.bytes;
        }
        return total;
    }

    /** Segments with nothing left in them, except the newest one that holds a record. */
    function deadSegments(): number[] {
        const withRecords = [...segments.values()].filter((one) => one.holdsRecord).map((one) => one.seq);
        const newest = withRecords.length > 0 ? Math.max(...withRecords) : 0;
        return [...segments.values()]
            .filter((one) => one.seq < newest && !one.holdsCarry && one.maxN <= acked)
            .map((one) => one.seq);
    }

    async function trimDead() {
        const dead = deadSegments();
        if (dead.length === 0) {
            return;
        }
        await files.trim(key, dead);
        for (const seq of dead) {
            segments.delete(seq);
        }
    }

    /**
     * Whether a replayable event would pass the caps. While the last replay's
     * backlog is unacknowledged, only the events after it count, and the
     * byte cap waits: growth is then bounded by what the log held plus the
     * event cap.
     */
    function overCaps(): boolean {
        const backlog = entries.findIndex((entry) => entry.event.n > backlogEnd);
        const inBacklog = backlog === -1 ? entries.length : backlog;
        if (inBacklog > 0) {
            return entries.length - inBacklog + carry.length >= maxEvents;
        }
        return entries.length + carry.length >= maxEvents || totalBytes() >= maxBytes;
    }

    async function startStream(next: string, kept: CarriedEntry[], replayNeeded: boolean) {
        const record: StreamRecord = {
            t: 's',
            s: next,
            carry: kept.map((entry) => ({ event: entry.event, keep: entry.keep })),
            replay: replayNeeded
        };
        await write(record, true);
        acked = 0;
        await trimDead();
    }

    return {
        key,
        stream: () => stream,
        useStream: (next) =>
            serial(async () => {
                if (stream !== null) {
                    throw new Error('The outbox already has a stream');
                }
                await startStream(next, [], false);
            }),
        append: (event, options = {}) =>
            serial(async () => {
                if (stream === null) {
                    throw new Error('The outbox has no stream yet');
                }
                const keep = options.keep === true;
                const kept = isKept({ event, keep });
                // A replay into a new stream is never refused: the server is reachable then, and a refused line
                // would start the replay over, for ever if the log since the cursor is larger than the caps.
                if (!kept && !replay && overCaps()) {
                    return 'full';
                }
                await write({ t: 'e', s: stream, e: event, ...keepFlag(keep) }, kept);
                return 'stored';
            }),
        peek: (limit) => entries.slice(0, Math.max(0, limit)).map((entry) => entry.event),
        ackThrough: (n) =>
            serial(async () => {
                if (n <= acked) {
                    return;
                }
                acked = n;
                entries = entries.filter((entry) => entry.event.n > n);
                await trimDead();
            }),
        discard: (n) =>
            serial(async () => {
                if (stream === null) {
                    throw new Error('The outbox has no stream yet');
                }
                if (!entries.some((entry) => entry.event.n === n)) {
                    return;
                }
                await write({ t: 'd', s: stream, n }, true);
            }),
        dropReplayable: (next) =>
            serial(() =>
                startStream(
                    next,
                    // An `initial` event only restates the state at a hello; the new stream gets its own.
                    [...carry, ...entries.filter(isKept).map(unnumber)].filter(
                        (entry) => !(entry.event.kind === 'state' && entry.event.initial)
                    ),
                    true
                )
            ),
        carry: (event, options = {}) =>
            serial(async () => {
                if (stream === null) {
                    throw new Error('The outbox has no stream yet');
                }
                await write({ t: 'c', s: stream, e: event, ...keepFlag(options.keep === true) }, true);
            }),
        replayPending: () => replay,
        carried: () => carry.slice(),
        placeCarried: (events) =>
            serial(async () => {
                if (stream === null) {
                    throw new Error('The outbox has no stream yet');
                }
                await write(
                    { t: 'p', s: stream, events: events.map((entry) => ({ e: entry.event, ...keepFlag(entry.keep) })) },
                    true
                );
            }),
        insertAhead: (after, events, options = {}) =>
            serial(async () => {
                if (stream === null) {
                    throw new Error('The outbox has no stream yet');
                }
                if (events.length === 0) {
                    return;
                }
                await write(
                    {
                        t: 'g',
                        s: stream,
                        after,
                        events: events.map((entry) => ({ e: entry.event, ...keepFlag(entry.keep) })),
                        ...(options.gap === undefined ? {} : { gap: options.gap }),
                        ...(options.more === true ? { more: true as const } : {})
                    },
                    true
                );
            }),
        nonReplayable: () => [...carry, ...entries.filter(isKept).map(unnumber)],
        highestN: () => highest,
        oldestLogEvent: () => entries.find((entry) => entry.event.kind === 'log')?.event ?? null,
        size: () => ({ events: entries.length + carry.length, bytes: totalBytes(), skipped })
    };
}

function unnumber(entry: OutboxEntry): CarriedEntry {
    const { n: _n, ...event } = entry.event;
    return { event, keep: entry.keep };
}

function isRecord(value: unknown): value is OutboxRecord {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.s !== 'string') {
        return false;
    }
    switch (record.t) {
        case 's':
            return Array.isArray(record.carry) && typeof record.replay === 'boolean';
        case 'e':
            return isEvent(record.e, true);
        case 'c':
            return isEvent(record.e, false);
        case 'p':
            return Array.isArray(record.events) && record.events.every((placed) => isEvent(placed?.e, true));
        case 'g':
            return (
                Number.isInteger(record.after) &&
                (record.after as number) >= 0 &&
                Array.isArray(record.events) &&
                record.events.every((placed) => isEvent(placed?.e, true))
            );
        case 'd':
            return Number.isInteger(record.n) && (record.n as number) > 0;
        default:
            return false;
    }
}

function isEvent(value: unknown, numbered: boolean): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const event = value as Record<string, unknown>;
    if (numbered && !(Number.isInteger(event.n) && (event.n as number) > 0)) {
        return false;
    }
    return event.kind === 'log' || event.kind === 'notification-log' || event.kind === 'state';
}
