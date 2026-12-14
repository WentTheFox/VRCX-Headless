/**
 * Sends the outbox to the server over the device channel, one request at a
 * time, and numbers the events it stores.
 *
 * - `hello` on start, on every reconnect, before retrying a failed request, on a new stream, after `restart`, and on a
 *   game-state change while the server says to wait. Each successful `hello` is followed by a `state` event marked
 *   `initial`, so a session a rule closed reopens when the device comes back with the game still running.
 * - New events are numbered from the higher of the `nextN` the last `hello` gave and the outbox's highest number plus
 *   one: events still unsent keep their numbers, and a number the server has taken is never reused.
 * - Batches of up to 500 from `lastN + 1`; a keep-alive (an empty batch) every 15 s, only while the outbox is empty,
 *   which tells the server this device has caught up; a retry every 30 s while told to wait.
 * - On `restart`, and when the outbox is full, a new stream: the events that cannot be read again from the log (`state`
 *   events, forwarded crash-relaunch lines) are carried into it, the rest discarded, and after `hello` the reader
 *   replays the log from the server's cursor before the carried events are placed after it.
 */
import {
    DeviceBatchReply,
    DeviceHelloReply,
    type DeviceBatchType,
    type DeviceHelloReplyType,
    type DeviceHelloType
} from '../../shared/protocol/device.ts';
import type { DeviceIdentity } from './identity.ts';
import type { CarriedEntry, Outbox, OutboxEntry, UnnumberedEvent } from './outbox.ts';

/** What the reader sends at most per request; the server accepts up to 1,000, leaving room for a later reader. */
export const SENDER_BATCH_MAX = 500;
/**
 * What one request's events take at most, serialised. The server refuses a body over 1 MiB with a 413, which a count
 * limit alone cannot prevent for long lines: the same batch would be refused on every retry. One event always goes,
 * so the batch only ever shrinks to a single line.
 */
export const SENDER_BATCH_MAX_BYTES = 768 * 1024;

/** The leading part of `events` that fits `maxBytes` once serialised, at least one event. */
export function limitBatchBytes<T>(events: T[], maxBytes: number = SENDER_BATCH_MAX_BYTES): T[] {
    let total = 2;
    for (let i = 0; i < events.length; i += 1) {
        total += JSON.stringify(events[i]).length + 1;
        if (total > maxBytes && i > 0) {
            return events.slice(0, i);
        }
    }
    return events;
}
export const KEEP_ALIVE_MS = 15_000;
export const WAIT_RETRY_MS = 30_000;
export const BACKOFF_FIRST_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;

/** The main process relays each request (`vrcx-device-*`) and answers this. */
export type DeviceReply =
    | { httpStatus: number; body: unknown; retryAfter?: number | null }
    | { transportError: string; error?: string };

/** The main process fills in the device's name and platform. */
export type HelloBody = Omit<DeviceHelloType, 'name' | 'platform'>;

export type DeviceTransport = {
    hello(body: HelloBody): Promise<DeviceReply>;
    events(body: DeviceBatchType): Promise<DeviceReply>;
};

export type GameState = { gameRunning: boolean; steamVRRunning: boolean };

/**
 * Replays the log from the server's cursor into the outbox, through
 * `sender.append`, and answers the time of the newest replayed line, or null
 * when it replayed none. The device reader provides it.
 */
export type ReplayFromCursor = (cursor: string) => Promise<{ newestAt: string | null }>;

/** What the reader may do after a successful `hello`, before its `initial` event. */
export type HelloContext = {
    reply: DeviceHelloReplyType;
    /** Whether this `hello` started a new stream and the log was replayed into it. */
    replayed: boolean;
    /**
     * Stores log lines the server lacks ahead of every unsent event, numbered
     * from `lastN + 1`; the unsent events move up after them.
     */
    insertAhead(events: UnnumberedEvent[]): Promise<void>;
};

/** The most events one record of lines put ahead carries, well inside the main process's limit for one append. */
export const INSERT_AHEAD_CHUNK = 1000;

export type SenderOptions = {
    transport: DeviceTransport;
    outbox: Outbox;
    identity: DeviceIdentity;
    gameState: () => GameState;
    replay: ReplayFromCursor;
    onHello?: (reply: DeviceHelloReplyType) => void;
    /** A `hello` was refused or not answered. */
    onHelloFailed?: () => void;
    /** Runs after each successful `hello` and any replay, before the `initial` event. */
    afterHello?: (context: HelloContext) => Promise<void>;
    newStreamId?: () => string;
    log?: (message: string, detail?: unknown) => void;
};

export type SenderState = {
    stream: string | null;
    lastN: number;
    nextN: number;
    seat: boolean;
    waiting: boolean;
    cursor: string | null;
    failures: number;
};

export type DeviceSender = {
    start(): void;
    stop(): Promise<void>;
    /** Numbers and stores an event, then sends it as soon as the channel is idle. */
    append(event: UnnumberedEvent, options?: { keep?: boolean }): Promise<void>;
    /** The game state changed: a device told to wait says hello again at once. */
    gameStateChanged(): void;
    /** The server can be reached again: say hello before anything else. */
    reconnect(): void;
    state(): SenderState;
};

const noop = () => undefined;

const isKept = (event: { kind: string }, keep: boolean) => event.kind === 'state' || keep;

/** Doubles from the first delay up to the cap; a server's `Retry-After` is followed, within the cap. */
function failureDelay(count: number, after: number | null): number {
    if (after !== null && after > 0) {
        return Math.min(after * 1000, BACKOFF_MAX_MS);
    }
    return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, count - 1), BACKOFF_MAX_MS);
}

export function createDeviceSender(options: SenderOptions): DeviceSender {
    const { transport, outbox, identity, gameState, replay } = options;
    const newStreamId = options.newStreamId ?? (() => crypto.randomUUID());
    const log = options.log ?? (() => undefined);

    let running = false;
    let loop: Promise<void> | null = null;
    let needHello = true;
    let lastN = 0;
    let nextN = 1;
    let nextNumber = 1;
    let seat = false;
    let waiting = false;
    let cursor: string | null = null;
    let failures = 0;
    let retryAfter: number | null = null;
    /** Shrunk after a 413 so the next batch fits what the server accepts; reset on a new stream. */
    let batchBytes = SENDER_BATCH_MAX_BYTES;
    /** True while the reader replays into a new stream: replayed lines are numbered, kept events wait. */
    let replaying = false;

    let wake: () => void = noop;
    function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            if (!running) {
                // Stopped while a request was out: nothing more to wait for.
                resolve();
                return;
            }
            const handle = setTimeout(() => {
                wake = noop;
                resolve();
            }, ms);
            wake = () => {
                clearTimeout(handle);
                wake = noop;
                resolve();
            };
        });
    }

    // Numbering and stream changes happen one at a time, in the order they were asked for.
    let chain: Promise<unknown> = Promise.resolve();
    function serial<T>(task: () => Promise<T>): Promise<T> {
        const next = chain.then(task, task);
        chain = next.catch(noop);
        return next;
    }

    async function ensureStream(): Promise<string> {
        const current = outbox.stream();
        if (current !== null) {
            if (identity.stream() !== current) {
                await identity.setStream(current);
            }
            return current;
        }
        // An outbox lost with its stream kept: the server's nextN keeps numbers unique.
        const stream = identity.stream() ?? newStreamId();
        await outbox.useStream(stream);
        if (identity.stream() !== stream) {
            await identity.setStream(stream);
        }
        return stream;
    }

    function takeNumber(): number {
        const n = Math.max(nextNumber, nextN, outbox.highestN() + 1);
        nextNumber = n + 1;
        return n;
    }

    /**
     * Runs a write that numbers events, giving the numbers back if it fails:
     * the outbox fails a write only when the record did not reach the file,
     * and a number never stored must not be skipped, or the server would see
     * a gap and answer `restart`.
     */
    async function numbering<T>(write: () => Promise<T>): Promise<T> {
        const before = nextNumber;
        try {
            return await write();
        } catch (err) {
            nextNumber = before;
            throw err;
        }
    }

    /** Starts a new stream that keeps only the events the log cannot give again. */
    async function newStream() {
        const stream = newStreamId();
        await outbox.dropReplayable(stream);
        await identity.setStream(stream);
        lastN = 0;
        nextN = 1;
        nextNumber = 1;
        batchBytes = SENDER_BATCH_MAX_BYTES;
        needHello = true;
    }

    async function store(event: UnnumberedEvent, keep: boolean) {
        await ensureStream();
        const kept = isKept(event, keep);
        if (outbox.replayPending()) {
            if (kept) {
                await outbox.carry(event, { keep });
            } else if (replaying) {
                await storeNumbered(event, keep);
            }
            // Otherwise the replay reads this line from the log again.
            return;
        }
        await storeNumbered(event, keep);
    }

    async function storeNumbered(event: UnnumberedEvent, keep: boolean) {
        const result = await numbering(() => outbox.append({ ...event, n: takeNumber() }, { keep }));
        if (result === 'full') {
            log('device outbox full: starting a new stream and replaying the log');
            replaying = false;
            await newStream();
        }
    }

    function stateEvent(initial: boolean): UnnumberedEvent {
        return { kind: 'state', at: new Date().toISOString(), initial, ...gameState() };
    }

    function noteFailure(reply: DeviceReply | null, what: string) {
        failures += 1;
        needHello = true;
        retryAfter = reply && 'httpStatus' in reply ? (reply.retryAfter ?? null) : null;
        log(`device ${what} failed`, reply);
    }

    /**
     * Lines a replay stored before it failed, or before the app stopped,
     * would be stored again under new numbers by the next replay. Nothing is
     * sent while a replay runs, so a new stream drops them unsent; the kept
     * events wait on as before.
     */
    async function discardUnfinishedReplay() {
        if (outbox.replayPending() && outbox.peek(1).length > 0) {
            log('device replay did not finish: discarding the lines it stored before replaying again');
            await newStream();
        }
    }

    async function hello(): Promise<boolean> {
        await serial(discardUnfinishedReplay);
        const stream = await serial(ensureStream);
        let reply: DeviceReply | null = null;
        try {
            reply = await transport.hello({ deviceId: identity.deviceId, stream, ...gameState() });
        } catch (err) {
            noteFailure({ transportError: 'unknown', error: String(err) }, 'hello');
            options.onHelloFailed?.();
            return false;
        }
        const parsed =
            'httpStatus' in reply && reply.httpStatus === 200 ? DeviceHelloReply.safeParse(reply.body) : null;
        if (!parsed?.success) {
            noteFailure(reply, 'hello');
            options.onHelloFailed?.();
            return false;
        }
        const answer = parsed.data;
        lastN = answer.lastN;
        nextN = answer.nextN;
        seat = answer.seat;
        cursor = answer.cursor;
        await outbox.ackThrough(lastN);
        options.onHello?.(answer);
        const replayed = outbox.replayPending();
        if (replayed) {
            replaying = true;
            let newestAt: string | null = null;
            try {
                ({ newestAt } = await replay(answer.cursor));
            } catch (err) {
                replaying = false;
                await serial(discardUnfinishedReplay);
                noteFailure({ transportError: 'replay', error: String(err) }, 'replay');
                return false;
            }
            try {
                // A live line read between the replay's end and this is numbered, not dropped: the replay is over.
                await serial(() => placeCarried(newestAt));
            } finally {
                replaying = false;
            }
        }
        await options.afterHello?.({
            reply: answer,
            replayed,
            insertAhead: (events) => serial(() => insertAhead(events))
        });
        await serial(() => storeNumbered(stateEvent(true), false));
        needHello = false;
        failures = 0;
        retryAfter = null;
        return true;
    }

    /**
     * Numbers the carried events after the replayed lines. A `state` event
     * from inside the replayed span is dropped: the replay has already closed
     * that past session from the log, and a stop placed after it would stamp
     * "left" rows that contradict it.
     */
    async function placeCarried(newestAt: string | null) {
        const newest = newestAt === null ? null : Date.parse(newestAt);
        const placed: CarriedEntry[] = [];
        for (const entry of outbox.carried()) {
            if (entry.event.kind === 'state' && newest !== null && Date.parse(entry.event.at) <= newest) {
                continue;
            }
            placed.push({ event: entry.event, keep: entry.keep });
        }
        await numbering(() =>
            outbox.placeCarried(
                placed.map((entry) => ({ event: { ...entry.event, n: takeNumber() }, keep: entry.keep }))
            )
        );
    }

    async function insertAhead(events: UnnumberedEvent[]) {
        // One gap in several records: the outbox moves nothing until the last one is stored.
        const gap = crypto.randomUUID();
        for (let start = 0; start < events.length; start += INSERT_AHEAD_CHUNK) {
            const chunk = events.slice(start, start + INSERT_AHEAD_CHUNK);
            const numbered: OutboxEntry[] = chunk.map((event, i) => ({
                event: { ...event, n: lastN + 1 + start + i },
                keep: false
            }));
            const more = start + INSERT_AHEAD_CHUNK < events.length;
            // oxlint-disable-next-line eslint/no-await-in-loop -- the parts are stored in order
            await outbox.insertAhead(lastN, numbered, { gap, more });
        }
    }

    /** The outbox event `n` is gone: drop it, then start a new stream so kept events are not carried back. */
    async function discardAndRestart(n: number, what: string) {
        log(`device ${what}: discarding event ${n} and starting a new stream`);
        waiting = false;
        await serial(async () => {
            await outbox.discard(n);
            await newStream();
        });
    }

    async function send(events: OutboxEntry['event'][]) {
        const stream = outbox.stream();
        const body: DeviceBatchType = {
            deviceId: identity.deviceId,
            stream,
            first: events[0]?.n ?? lastN + 1,
            ...gameState(),
            events
        };
        let reply: DeviceReply;
        try {
            reply = await transport.events(body);
        } catch (err) {
            noteFailure({ transportError: 'unknown', error: String(err) }, 'events');
            return;
        }
        if ('httpStatus' in reply && reply.httpStatus === 413) {
            if (events.length > 1) {
                // The server refuses a body over its limit before reading it: send a smaller batch.
                const size = JSON.stringify(body).length;
                batchBytes = Math.max(1, Math.floor(Math.min(batchBytes, size) / 2));
                log('device batch too large: sending a smaller one', { events: events.length, batchBytes });
                return;
            }
            if (events.length === 1) {
                const oversized = events[0];
                await discardAndRestart(oversized.n, 'event too large for the server');
                return;
            }
            // An empty batch has no event to drop: treat it as any other failure.
        }
        if (
            'httpStatus' in reply &&
            reply.httpStatus === 400 &&
            typeof reply.body === 'object' &&
            reply.body !== null
        ) {
            const refusal = reply.body as { reason?: unknown; index?: unknown; error?: unknown };
            if (refusal.reason === 'misnumbered') {
                log('device batch numbering refused by the server: starting a new stream', refusal.error);
                waiting = false;
                await serial(newStream);
                return;
            }
            if (
                refusal.reason === 'invalid-event' &&
                Number.isInteger(refusal.index) &&
                (refusal.index as number) >= 0 &&
                (refusal.index as number) < events.length
            ) {
                await discardAndRestart(events[refusal.index as number].n, 'event refused by the server');
                return;
            }
        }
        const parsed =
            'httpStatus' in reply && reply.httpStatus === 200 ? DeviceBatchReply.safeParse(reply.body) : null;
        if (!parsed?.success) {
            noteFailure(reply, 'events');
            return;
        }
        failures = 0;
        retryAfter = null;
        const answer = parsed.data;
        if ('restart' in answer) {
            log('device stream unknown to the server: starting a new stream');
            waiting = false;
            await serial(newStream);
            return;
        }
        lastN = Math.max(lastN, answer.acked);
        await outbox.ackThrough(lastN);
        waiting = answer.wait === true;
    }

    /** One request, or one wait: hello when needed, then a batch, a keep-alive, or the pause after a failure. */
    async function step() {
        try {
            if (needHello && !(await hello())) {
                await sleep(failureDelay(failures, retryAfter));
                return;
            }
            const batch = limitBatchBytes(
                outbox.peek(SENDER_BATCH_MAX).filter((event) => event.n > lastN),
                batchBytes
            );
            if (batch.length > 0) {
                await send(batch);
            } else {
                await sleep(KEEP_ALIVE_MS);
                if (!running || needHello || outbox.peek(1).length > 0) {
                    return;
                }
                await send([]);
            }
            if (!running) {
                return;
            }
            if (needHello) {
                await sleep(failureDelay(failures, retryAfter));
            } else if (waiting) {
                await sleep(WAIT_RETRY_MS);
            }
        } catch (err) {
            failures += 1;
            needHello = true;
            log('device sender error', err);
            await sleep(failureDelay(failures, null));
        }
    }

    const isRunning = () => running;

    async function run() {
        while (isRunning()) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time, each after the last
            await step();
        }
    }

    return {
        start() {
            if (running) {
                return;
            }
            running = true;
            loop = run();
        },
        async stop() {
            running = false;
            wake();
            await loop;
            loop = null;
        },
        async append(event, appendOptions = {}) {
            await serial(() => store(event, appendOptions.keep === true));
            if (!waiting) {
                wake();
            }
        },
        gameStateChanged() {
            if (waiting) {
                needHello = true;
                wake();
            }
        },
        reconnect() {
            needHello = true;
            wake();
        },
        state: () => ({ stream: outbox.stream(), lastN, nextN, seat, waiting, cursor, failures })
    };
}
