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
import type { Outbox, OutboxEntry, UnnumberedEvent } from './outbox.ts';

/** What the reader sends at most per request; the server accepts up to 1,000, leaving room for a later reader. */
export const SENDER_BATCH_MAX = 500;
export const KEEP_ALIVE_MS = 15_000;
export const WAIT_RETRY_MS = 30_000;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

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
const INSERT_AHEAD_CHUNK = 1000;

export type Timers = {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
};

export type SenderOptions = {
    transport: DeviceTransport;
    outbox: Outbox;
    identity: DeviceIdentity;
    gameState: () => GameState;
    replay?: ReplayFromCursor;
    onHello?: (reply: DeviceHelloReplyType) => void;
    /** A `hello` was refused or not answered. */
    onHelloFailed?: () => void;
    /** Runs after each successful `hello` and any replay, before the `initial` event. */
    afterHello?: (context: HelloContext) => Promise<void>;
    newStreamId?: () => string;
    now?: () => Date;
    timers?: Timers;
    keepAliveMs?: number;
    waitRetryMs?: number;
    backoffFirstMs?: number;
    backoffMaxMs?: number;
    /** Events per record of a gap put ahead; smaller in tests. */
    insertAheadChunk?: number;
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

const defaultTimers: Timers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

const noop = () => undefined;

const isKept = (event: { kind: string }, keep: boolean) => event.kind === 'state' || keep;

export function createDeviceSender(options: SenderOptions): DeviceSender {
    const { transport, outbox, identity, gameState } = options;
    const replay: ReplayFromCursor = options.replay ?? (async () => ({ newestAt: null }));
    const newStreamId = options.newStreamId ?? (() => crypto.randomUUID());
    const now = options.now ?? (() => new Date());
    const timers = options.timers ?? defaultTimers;
    const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
    const waitRetryMs = options.waitRetryMs ?? WAIT_RETRY_MS;
    const backoffFirstMs = options.backoffFirstMs ?? BACKOFF_FIRST_MS;
    const backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
    const insertAheadChunk = options.insertAheadChunk ?? INSERT_AHEAD_CHUNK;
    const log = options.log ?? (() => undefined);

    /** Doubles from the first delay up to the cap; a server's `Retry-After` is followed, within the cap. */
    function failureDelay(count: number, after: number | null): number {
        if (after !== null && after > 0) {
            return Math.min(after * 1000, backoffMaxMs);
        }
        return Math.min(backoffFirstMs * 2 ** Math.max(0, count - 1), backoffMaxMs);
    }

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
    /** True while the reader replays into a new stream: replayed lines are numbered, kept events wait. */
    let replaying = false;

    let wake: () => void = noop;
    function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const handle = timers.setTimeout(() => {
                wake = noop;
                resolve();
            }, ms);
            wake = () => {
                timers.clearTimeout(handle);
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

    /** Starts a new stream that keeps only the events the log cannot give again. */
    async function newStream() {
        const stream = newStreamId();
        await outbox.dropReplayable(stream);
        await identity.setStream(stream);
        lastN = 0;
        nextN = 1;
        nextNumber = 1;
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
        const numbered = { ...event, n: takeNumber() };
        if ((await outbox.append(numbered, { keep })) === 'full') {
            log('device outbox full: starting a new stream and replaying the log');
            replaying = false;
            await newStream();
        }
    }

    function stateEvent(initial: boolean): UnnumberedEvent {
        return { kind: 'state', at: now().toISOString(), initial, ...gameState() };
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
            if (outbox.stream() !== stream) {
                // The outbox filled during the replay and started another stream, which needs its own.
                replaying = false;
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
        const placed: OutboxEntry[] = [];
        for (const entry of outbox.carried()) {
            if (entry.event.kind === 'state' && newest !== null && Date.parse(entry.event.at) <= newest) {
                continue;
            }
            placed.push({ event: { ...entry.event, n: takeNumber() }, keep: entry.keep });
        }
        await outbox.placeCarried(placed);
    }

    async function insertAhead(events: UnnumberedEvent[]) {
        // One gap in several records: the outbox moves nothing until the last one is stored.
        const gap = crypto.randomUUID();
        for (let start = 0; start < events.length; start += insertAheadChunk) {
            const chunk = events.slice(start, start + insertAheadChunk);
            const numbered: OutboxEntry[] = chunk.map((event, i) => ({
                event: { ...event, n: lastN + 1 + start + i },
                keep: false
            }));
            const more = start + insertAheadChunk < events.length;
            // oxlint-disable-next-line eslint/no-await-in-loop -- the parts are stored in order
            await outbox.insertAhead(lastN, numbered, { gap, more });
        }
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
            const batch = outbox.peek(SENDER_BATCH_MAX).filter((event) => event.n > lastN);
            if (batch.length > 0) {
                await send(batch);
            } else {
                await sleep(keepAliveMs);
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
                await sleep(waitRetryMs);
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
