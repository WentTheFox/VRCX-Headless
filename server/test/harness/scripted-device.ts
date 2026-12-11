/**
 * A desktop device that speaks the device channel directly: `hello`, numbered
 * batches of log lines and game-state events, keep-alives, and the seat
 * actions. Scenarios drive it where they need exact control over what a
 * device sends: a batch whose reply is lost and is sent again, a device that
 * restarts with its outbox, a new stream after the server answers `restart`.
 *
 * It signs in as the desktop does, with a TOTP code on `POST /api/login`, and
 * sends the session as `Authorization: Bearer`: the device routes refuse a
 * cookie session.
 *
 * Its input lines are LogWatcher's own output for a fixture (`fixtureLines`,
 * `readLogDump`), so what it sends is what a real reader would forward.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { generateTotpCode } from '../../src/totp.ts';
import {
    DEVICE_ROUTES,
    isForwardedType,
    READER_BATCH_MAX,
    type DeviceBatch,
    type DeviceBatchReply,
    type DeviceEvent,
    type DeviceHello,
    type DeviceHelloReply,
    type DeviceLine,
    type DeviceLogEvent,
    type DeviceNotificationEvent,
    type DevicePlatform,
    type DeviceStateEvent
} from './device-types.ts';
import { repoRoot } from './launcher.ts';
import type { HarnessServer } from './scripted-client.ts';

/** A device route answered something other than a 200 with JSON. */
export class DeviceRequestError extends Error {
    status: number;
    body: string;
    constructor(route: string, status: number, body: string) {
        super(`${route} answered ${status}: ${body.slice(0, 200)}`);
        this.name = 'DeviceRequestError';
        this.status = status;
        this.body = body;
    }
}

/** An event before it has a number. */
export type UnnumberedEvent =
    | Omit<DeviceLogEvent, 'n'>
    | Omit<DeviceNotificationEvent, 'n'>
    | Omit<DeviceStateEvent, 'n'>;

/**
 * What the reader carries into a new stream: the events it cannot read again from the log. They are `state` events
 * and the synthetic crash-relaunch `event` lines.
 */
export type CarriedEvent = Omit<DeviceStateEvent, 'n'> | (Omit<DeviceLogEvent, 'n'> & { crashRelaunch: true });

export type GameState = { gameRunning: boolean; steamVRRunning: boolean };

export type DeviceRequest = { route: string; body: unknown; status: number | null; reply: unknown };

/** What survives a restart of the desktop client: the stream and its outbox. */
export type RememberedDevice = {
    deviceId: string;
    streamId: string;
    outbox: DeviceEvent[];
    /** The highest number given to an event so far. */
    highestN: number;
    lastN: number;
    nextN: number;
    state: GameState;
    /** The time of the newest log line forwarded to the outbox, in ms; a replay starts after it. */
    newestLine: number;
    /** The numbers of the crash-relaunch lines in the outbox. */
    crashRelaunch: number[];
};

export type ScriptedDeviceOptions = {
    server: HarnessServer;
    /** Log lines the device replays after its first `hello`, from LogWatcher's output for a fixture. */
    lines?: DeviceLine[];
    /** Events per batch; the reader sends at most 500. */
    batchSize?: number;
    streamId?: string;
    deviceId?: string;
    name?: string;
    platform?: DevicePlatform;
    state?: GameState;
    /** A bearer session to reuse; one is made with a TOTP code otherwise. */
    token?: string;
    /** Carried over from `restart()`. */
    remembered?: RememberedDevice;
};

export type ScriptedDevice = {
    readonly deviceId: string;
    readonly streamId: string;
    /** Events not yet acknowledged, in number order. */
    readonly outbox: DeviceEvent[];
    /** The `lastN` the server last reported, from a `hello` or an acknowledgement. */
    readonly lastN: number;
    readonly state: GameState;
    /** Every device request made, with its status (null when the reply was dropped) and reply. */
    readonly requests: DeviceRequest[];
    /** The last `hello` reply. */
    readonly lastHello: DeviceHelloReply | null;

    login: () => Promise<string>;
    /** Sends `hello`. On success, appends a `state` event marked `initial` unless told not to. */
    hello: (options?: { initial?: boolean }) => Promise<DeviceHelloReply>;
    /**
     * A start, in the reader's order: `hello`; the input lines after the server's cursor as replayed lines, less any
     * at or before the newest line already forwarded (after a restart, those are still in the outbox); then, on a new
     * stream, the carried events; then the `initial` state event.
     *
     * Of the carried events, a `state` event at or before the newest replayed line is dropped: the replay already
     * covers that span, and a stop stamped inside it would close a session the replay had moved past. Crash-relaunch
     * lines are always kept.
     */
    start: (options?: { carried?: CarriedEvent[] }) => Promise<DeviceHelloReply>;
    /**
     * Queues log lines as the reader does: device-only types (all but `vrc-quit`) are dropped before they take a
     * number.
     */
    queueLines: (lines: DeviceLine[], options?: { replay?: boolean }) => DeviceEvent[];
    /** Queues log lines exactly as given, device-only or malformed, for tests of what the server does with them. */
    queueRawLines: (lines: DeviceLine[], options?: { replay?: boolean }) => DeviceEvent[];
    queueNotifications: (lines: DeviceLine[]) => DeviceEvent[];
    /** A game-state change: updates the device's state and queues a `state` event. */
    queueState: (state: Partial<GameState> & { at?: string; initial?: boolean }) => DeviceStateEvent;
    queueEvents: (events: UnnumberedEvent[]) => DeviceEvent[];
    /**
     * The synthetic `event` line the desktop writes when it relaunches a crashed game. It cannot be read again from
     * the log, so a new stream carries it.
     */
    queueCrashRelaunch: (item: DeviceLine) => DeviceEvent;
    /**
     * Sends the next batch from the outbox, starting after `lastN`. With `dropReply`, the connection is cut once the
     * request is written: the server does the work and the device never hears back, as on a lost reply.
     *
     * @returns The reply, or null when it was dropped
     */
    sendBatch: (options?: { dropReply?: boolean; first?: number }) => Promise<DeviceBatchReply | null>;
    /** Sends the last batch again, byte for byte, as a retry after a lost reply does. */
    resend: (options?: { dropReply?: boolean }) => Promise<DeviceBatchReply | null>;
    /** An empty batch, the idle keep-alive. */
    keepAlive: () => Promise<DeviceBatchReply>;
    /**
     * Sends batches until the outbox is empty, or the server answers `wait` or `restart`. Throws if an
     * acknowledgement does not move `lastN` on, rather than sending the same batch again and again.
     */
    flush: (options?: { maxRequests?: number }) => Promise<DeviceBatchReply[]>;
    /**
     * Starts a new stream after an overflow or a `restart`: a new stream id, numbering from 1, an empty outbox, and a
     * replay from the server's cursor.
     *
     * @returns The events the reader carries into the new stream, in outbox order; pass them to `start({ carried })`
     */
    newStream: () => CarriedEvent[];
    /** What a restart of the desktop client keeps. */
    remember: () => RememberedDevice;
    /** A new instance, as after a restart of the desktop client: the same device, stream and outbox. */
    restart: (options?: Partial<Omit<ScriptedDeviceOptions, 'server' | 'remembered'>>) => ScriptedDevice;
    releaseSeat: () => Promise<{ released: boolean }>;
    forget: () => Promise<{ forgotten: boolean }>;
};

/** Each line of a LogDump output file (one JSON array per line). */
export function readLogDump(file: string): DeviceLine[] {
    return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as DeviceLine);
}

/**
 * A recorded fixture's LogWatcher output, from `tests/fixtures/vrchat-logs/<name>.expected.json`, in the format
 * LogWatcher sends it. The recording holds the log's wall-clock times without a zone, so the C# test passes on any
 * machine; they are given here as LogWatcher on a machine on UTC writes them, `yyyy-MM-ddTHH:mm:ss.fffZ`.
 */
export function fixtureLines(name: string): DeviceLine[] {
    const base = name.replace(/\.(txt|expected\.json)$/, '');
    const file = path.join(repoRoot, 'tests', 'fixtures', 'vrchat-logs', `${base}.expected.json`);
    const lines = JSON.parse(readFileSync(file, 'utf8')) as DeviceLine[];
    return lines.map((line) => line.with(1, `${line[1]}.000Z`));
}

/**
 * A log line's time as milliseconds. A time without a zone is UTC, as the
 * desktop reader (`client-desktop/device/reader.ts`) reads it: parsed bare it
 * would be local time, and the tests would pass only on a machine on UTC.
 */
function lineTime(line: DeviceLine): number {
    const value = line[1];
    return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`);
}

type SendResult = { status: number; body: string; retryAfter?: string | string[] | null } | null;

/** How often, and how far apart, a request answered 503 with Retry-After is tried again: up to a minute. */
const READY_RETRIES = 120;
const READY_RETRY_MS = 500;

function post(url: URL, headers: Record<string, string>, body: string, dropReply = false): Promise<SendResult> {
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method: 'POST',
            headers: {
                ...headers,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(body))
            }
        });
        if (dropReply) {
            // The request is cut on purpose once written; only the error that cut causes is expected. A failure
            // before then (a refused connection, a reset) means the server never got the request.
            let cut = false;
            req.once('finish', () => {
                cut = true;
                req.destroy();
                resolve(null);
            });
            req.on('error', (err) => {
                if (!cut) {
                    reject(err);
                }
            });
        } else {
            req.once('error', reject);
            req.once('response', (res) => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => (text += chunk));
                res.once('end', () =>
                    resolve({ status: res.statusCode ?? 0, body: text, retryAfter: res.headers['retry-after'] ?? null })
                );
            });
        }
        req.end(body);
    });
}

/**
 * @param options See {@link ScriptedDeviceOptions}
 */
export function createScriptedDevice(options: ScriptedDeviceOptions): ScriptedDevice {
    const { server, remembered } = options;
    const batchSize = options.batchSize ?? READER_BATCH_MAX;
    const deviceId = remembered?.deviceId ?? options.deviceId ?? randomUUID();
    const name = options.name ?? 'Scripted device';
    const platform = options.platform ?? 'windows';
    const lines = options.lines ?? [];
    const requests: DeviceRequest[] = [];

    let streamId = remembered?.streamId ?? options.streamId ?? randomUUID();
    let outbox: DeviceEvent[] = remembered ? structuredClone(remembered.outbox) : [];
    let highestN = remembered?.highestN ?? 0;
    let lastN = remembered?.lastN ?? 0;
    let nextN = remembered?.nextN ?? 1;
    let newestLine = remembered?.newestLine ?? Number.NEGATIVE_INFINITY;
    let crashRelaunch = new Set<number>(remembered?.crashRelaunch ?? []);
    let state: GameState = { ...(remembered?.state ?? options.state ?? { gameRunning: false, steamVRRunning: false }) };
    let token = options.token ?? null;
    let lastHello: DeviceHelloReply | null = null;
    let lastBatchBody: string | null = null;

    async function login(): Promise<string> {
        const reply = await post(
            new URL('/api/login', server.origin),
            {},
            JSON.stringify({ code: generateTotpCode(server.totpSecret) })
        );
        const parsed = JSON.parse(reply.body || '{}');
        if (reply.status !== 200 || typeof parsed.token !== 'string') {
            throw new DeviceRequestError('/api/login', reply.status, reply.body);
        }
        token = parsed.token;
        return token;
    }

    async function call<T>(
        route: string,
        payload: unknown,
        { dropReply = false, raw }: { dropReply?: boolean; raw?: string } = {}
    ) {
        if (!token) {
            await login();
        }
        const body = raw ?? JSON.stringify(payload);
        const entry: DeviceRequest = { route, body: JSON.parse(body), status: null, reply: null };
        requests.push(entry);
        let result = await post(new URL(route, server.origin), { Authorization: `Bearer ${token}` }, body, dropReply);
        // A server still starting answers 503 with Retry-After: the reader waits and tries again, as for any failed
        // request. Bounded, so a server that never becomes ready fails the step.
        for (
            let attempt = 0;
            result?.status === 503 && result.retryAfter != null && attempt < READY_RETRIES;
            attempt++
        ) {
            await new Promise((resolve) => setTimeout(resolve, READY_RETRY_MS));
            result = await post(new URL(route, server.origin), { Authorization: `Bearer ${token}` }, body, dropReply);
        }
        if (result === null) {
            return null;
        }
        entry.status = result.status;
        let parsed: unknown;
        try {
            parsed = JSON.parse(result.body);
        } catch {
            parsed = undefined;
        }
        entry.reply = parsed ?? result.body;
        if (result.status !== 200 || parsed === undefined) {
            throw new DeviceRequestError(route, result.status, result.body);
        }
        return parsed as T;
    }

    function number(event: UnnumberedEvent): DeviceEvent {
        // The outbox decides, unless it was lost with the stream kept; then the server's nextN does.
        const n = Math.max(nextN, highestN + 1, lastN + 1);
        highestN = n;
        const numbered: DeviceEvent = { ...event, n };
        outbox.push(numbered);
        return numbered;
    }

    const queueEvents = (events: UnnumberedEvent[]) => events.map(number);

    function queueState({ at, initial = false, ...change }: Partial<GameState> & { at?: string; initial?: boolean }) {
        state = { ...state, ...change };
        return number({ kind: 'state', at: at ?? new Date().toISOString(), initial, ...state }) as DeviceStateEvent;
    }

    function queueLines(items: DeviceLine[], queueOptions: { replay?: boolean } = {}) {
        return queueRawLines(
            items.filter((item) => isForwardedType(item[2])),
            queueOptions
        );
    }

    function queueRawLines(items: DeviceLine[], { replay = false }: { replay?: boolean } = {}) {
        for (const item of items) {
            newestLine = Math.max(newestLine, lineTime(item));
        }
        return queueEvents(items.map((item) => ({ kind: 'log', replay, item })));
    }

    function queueCrashRelaunch(item: DeviceLine) {
        const event = number({ kind: 'log', replay: false, item });
        crashRelaunch.add(event.n);
        return event;
    }

    function acknowledge(reply: DeviceBatchReply | null) {
        if (reply && 'acked' in reply) {
            lastN = Math.max(lastN, reply.acked);
            outbox = outbox.filter((event) => event.n > lastN);
        }
    }

    async function sendBody(body: string, dropReply: boolean) {
        lastBatchBody = body;
        const reply = await call<DeviceBatchReply>(DEVICE_ROUTES.events, null, { dropReply, raw: body });
        acknowledge(reply);
        return reply;
    }

    function batchBody(events: DeviceEvent[], first: number): string {
        const batch: DeviceBatch = { deviceId, stream: streamId, first, ...state, events };
        return JSON.stringify(batch);
    }

    async function sendBatch({ dropReply = false, first }: { dropReply?: boolean; first?: number } = {}) {
        // The reader drops what the server already has, so a batch starts after lastN.
        outbox = outbox.filter((event) => event.n > lastN);
        const events = outbox.slice(0, batchSize);
        return sendBody(batchBody(events, first ?? events[0]?.n ?? lastN + 1), dropReply);
    }

    const device: ScriptedDevice = {
        get deviceId() {
            return deviceId;
        },
        get streamId() {
            return streamId;
        },
        get outbox() {
            return outbox;
        },
        get lastN() {
            return lastN;
        },
        get state() {
            return { ...state };
        },
        get requests() {
            return requests;
        },
        get lastHello() {
            return lastHello;
        },
        login,
        async hello({ initial = true } = {}) {
            const hello: DeviceHello = { deviceId, name, platform, stream: streamId, ...state };
            const reply = await call<DeviceHelloReply>(DEVICE_ROUTES.hello, hello);
            lastHello = reply;
            lastN = reply.lastN;
            nextN = reply.nextN;
            outbox = outbox.filter((event) => event.n > lastN);
            if (initial) {
                queueState({ initial: true });
            }
            return reply;
        },
        async start({ carried = [] } = {}) {
            const reply = await device.hello({ initial: false });
            // LogWatcher is started a second before the cursor and skips lines at or before that time; the reader then
            // drops what it has already forwarded.
            const from = Math.max(Date.parse(reply.cursor) - 1000, newestLine);
            const replayed = lines.filter((line) => lineTime(line) > from && isForwardedType(line[2]));
            queueLines(replayed, { replay: true });
            const replayEnd = Math.max(Number.NEGATIVE_INFINITY, ...replayed.map(lineTime));
            for (const event of carried) {
                if ('crashRelaunch' in event) {
                    queueCrashRelaunch(event.item);
                } else if (Date.parse(event.at) > replayEnd) {
                    number(event);
                }
            }
            queueState({ initial: true });
            return reply;
        },
        queueLines,
        queueRawLines,
        queueCrashRelaunch,
        queueNotifications: (items) => queueEvents(items.map((item) => ({ kind: 'notification-log', item }))),
        queueState,
        queueEvents,
        sendBatch,
        async resend({ dropReply = false } = {}) {
            if (lastBatchBody === null) {
                throw new Error('No batch has been sent yet');
            }
            return sendBody(lastBatchBody, dropReply);
        },
        async keepAlive() {
            return sendBody(batchBody([], lastN + 1), false);
        },
        async flush({ maxRequests = 1000 } = {}) {
            const replies: DeviceBatchReply[] = [];
            for (let i = 0; i < maxRequests && outbox.some((event) => event.n > lastN); i++) {
                const before = lastN;
                const reply = await sendBatch();
                replies.push(reply);
                if ('restart' in reply || reply.wait) {
                    break;
                }
                if (lastN <= before) {
                    throw new Error(`The server acknowledged ${reply.acked}, which does not move on from ${before}`);
                }
            }
            return replies;
        },
        newStream() {
            const kept: CarriedEvent[] = [];
            for (const { n, ...event } of outbox) {
                if (event.kind === 'state') {
                    kept.push(event);
                } else if (event.kind === 'log' && crashRelaunch.has(n)) {
                    kept.push({ ...event, crashRelaunch: true });
                }
            }
            streamId = randomUUID();
            crashRelaunch = new Set();
            // The new stream replays from the server's cursor, not from what the old one forwarded.
            newestLine = Number.NEGATIVE_INFINITY;
            outbox = [];
            highestN = 0;
            lastN = 0;
            nextN = 1;
            lastBatchBody = null;
            return kept;
        },
        remember: () => ({
            deviceId,
            streamId,
            outbox: structuredClone(outbox),
            highestN,
            lastN,
            nextN,
            state: { ...state },
            newestLine,
            crashRelaunch: [...crashRelaunch]
        }),
        restart: (overrides = {}) =>
            createScriptedDevice({
                server,
                lines,
                batchSize,
                name,
                platform,
                // The desktop keeps its session across a restart.
                token: token ?? undefined,
                ...overrides,
                remembered: device.remember()
            }),
        releaseSeat: () => call<{ released: boolean }>(DEVICE_ROUTES.releaseSeat, { deviceId }),
        forget: () => call<{ forgotten: boolean }>(DEVICE_ROUTES.forget, { deviceId })
    };
    return device;
}
