/**
 * Test doubles shared by the desktop device-channel tests: the main
 * process's outbox files and `VRCXStorage` in memory, and an in-memory
 * server that follows the device channel's rules (an unknown stream or a
 * gap answers `restart`, an overlap skips what it has, `wait` while another
 * device holds the seat).
 */
import { vi } from 'vitest';

import { DeviceBatch, type DeviceBatchType } from '../../../shared/protocol/device.ts';
import type { IdentityStorage } from '../../../client-desktop/device/identity.ts';
import type { DeviceEvent, OutboxFiles } from '../../../client-desktop/device/outbox.ts';
import { READ_PASS_WAIT_MS } from '../../../client-desktop/device/reader.ts';
import type { DeviceReply, HelloBody } from '../../../client-desktop/device/sender.ts';
import type { FakeLogWatcher } from '../harness/fake-logwatcher.ts';

export const DEVICE = '0f8e6c0a-3a4b-4c5d-8e9f-0a1b2c3d4e5f';
export const KEY = 'server-0000000000000000';

/** Segment files in memory, as the main process keeps them on disk; each `read()` starts a new run's segment. */
export function memoryFiles(key = KEY): OutboxFiles & { segments: Map<number, unknown[]> } {
    const segments = new Map<number, unknown[]>();
    let active = 1;
    return {
        segments,
        async read() {
            active = Math.max(0, ...segments.keys()) + 1;
            return {
                key,
                segments: [...segments.entries()].map(([seq, records]) => ({
                    seq,
                    bytes: JSON.stringify(records).length,
                    records: structuredClone(records),
                    skipped: 0
                }))
            };
        },
        async append(_key, record) {
            const into = segments.get(active) ?? [];
            into.push(structuredClone(record));
            segments.set(active, into);
            return { seq: active, bytes: JSON.stringify(into).length };
        },
        async trim(_key, seqs) {
            for (const seq of seqs) {
                segments.delete(seq);
            }
        }
    };
}

/** `VRCXStorage`, holding this desktop's device id. */
export function memoryStorage(): IdentityStorage & { values: Map<string, string> } {
    const values = new Map<string, string>([['VRCX_DeviceId', DEVICE]]);
    return {
        values,
        Get: async (key) => values.get(key) ?? '',
        Set: async (key, value) => void values.set(key, value)
    };
}

type Stream = { lastN: number; received: DeviceEvent[] };

/** The server's side of the channel, recording every request and what it processed per stream. */
export function fakeServer(cursor = '2026-12-10T09:00:00.000Z') {
    const streams = new Map<string, Stream>();
    /** Every request, with the (fake) time it was made. */
    const requests: { route: 'hello' | 'events'; body: any; at: number }[] = [];
    const server = {
        cursor,
        streams,
        requests,
        seat: true,
        /** Every request fails as if the server could not be reached. */
        down: false,
        /** Requests to fail: a hello as unreachable, a batch by throwing. */
        fail: 0,
        /** Hellos to answer 503, with this `Retry-After`. */
        unavailable: 0,
        retryAfter: null as number | null,
        /** Hellos to answer with a body that is not a hello reply. */
        malformed: 0,
        /** Batches to answer with `wait: true`. */
        wait: 0,
        /** Batches to process whose reply is then lost. */
        dropReply: 0,
        /** Largest serialised batch body accepted; larger answers 413 as the server's HTTP layer does. */
        maxBodyBytes: 1024 * 1024,
        restartNext: false,
        /** Indexes of the requests that failed. */
        failedAt: [] as number[],
        stream: (id: string) => streams.get(id),
        received: (id: string) => streams.get(id)?.received ?? [],
        /** Everything processed, over every stream, in the order the streams were first seen. */
        all: () => [...streams.values()].flatMap((stream) => stream.received),
        helloCount: () => requests.filter((request) => request.route === 'hello').length,
        batches: () => requests.filter((request) => request.route === 'events').map((request) => request.body),
        async hello(body: HelloBody): Promise<DeviceReply> {
            requests.push({ route: 'hello', body, at: Date.now() });
            if (server.down || server.fail > 0) {
                server.fail = Math.max(0, server.fail - 1);
                server.failedAt.push(requests.length - 1);
                return { transportError: 'refused', error: 'down' };
            }
            if (server.malformed > 0) {
                server.malformed -= 1;
                return { httpStatus: 200, body: { seat: 'yes' } };
            }
            if (server.unavailable > 0) {
                server.unavailable -= 1;
                return { httpStatus: 503, body: { ok: false }, retryAfter: server.retryAfter };
            }
            const known = streams.get(body.stream) ?? { lastN: 0, received: [] };
            streams.set(body.stream, known);
            return {
                httpStatus: 200,
                body: { seat: server.seat, cursor: server.cursor, lastN: known.lastN, nextN: known.lastN + 1 }
            };
        },
        async events(body: DeviceBatchType): Promise<DeviceReply> {
            requests.push({ route: 'events', body, at: Date.now() });
            if (server.down) {
                server.failedAt.push(requests.length - 1);
                return { transportError: 'refused', error: 'down' };
            }
            if (server.fail > 0) {
                server.fail -= 1;
                server.failedAt.push(requests.length - 1);
                throw new Error('network down');
            }
            if (JSON.stringify(body).length > server.maxBodyBytes) {
                return { httpStatus: 413, body: { ok: false, error: 'Request body too large' } };
            }
            const parsed = DeviceBatch.safeParse(body);
            if (!parsed.success) {
                // As the server refuses a batch outside the protocol, naming the offending event when it can.
                const issue = parsed.error.issues.find(
                    (one) => one.path[0] === 'events' && typeof one.path[1] === 'number'
                );
                const index = issue === undefined ? undefined : assertNumber(issue.path[1]);
                return {
                    httpStatus: 400,
                    body: {
                        ok: false,
                        error: 'Invalid batch',
                        ...(index === undefined ? {} : { index, reason: 'invalid-event' })
                    }
                };
            }
            const misnumbered = body.events.findIndex((event, index) => event.n !== body.first + index);
            if (misnumbered !== -1) {
                return {
                    httpStatus: 400,
                    body: {
                        ok: false,
                        error: `Event ${misnumbered} is numbered ${body.events[misnumbered].n}, not ${body.first + misnumbered}`,
                        index: misnumbered,
                        reason: 'misnumbered'
                    }
                };
            }
            const known = streams.get(body.stream);
            if (server.restartNext || !known || body.first > known.lastN + 1) {
                server.restartNext = false;
                return { httpStatus: 200, body: { restart: true } };
            }
            if (server.wait > 0) {
                server.wait -= 1;
                return { httpStatus: 200, body: { acked: known.lastN, wait: true } };
            }
            for (const event of body.events) {
                if (event.n > known.lastN) {
                    known.received.push(event);
                    known.lastN = event.n;
                }
            }
            if (server.dropReply > 0) {
                server.dropReply -= 1;
                server.failedAt.push(requests.length - 1);
                return { transportError: 'timeout', error: 'the reply was lost' };
            }
            return { httpStatus: 200, body: { acked: known.lastN } };
        }
    };
    return server;
}

function assertNumber(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

export type FakeServer = ReturnType<typeof fakeServer>;

/**
 * Advances fake time in small steps until `check` passes: the sender's
 * waits are real timers, so a test sees exactly how long each one lasts.
 */
export async function eventually(check: () => void, { step = 50, within = 120_000 } = {}): Promise<void> {
    for (let waited = 0; ; waited += step) {
        try {
            check();
            return;
        } catch (err) {
            if (waited >= within) {
                throw err;
            }
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- time moves one step at a time
        await vi.advanceTimersByTimeAsync(step);
    }
}

/** Advances fake time to `at`, epoch ms. */
export async function advanceTo(at: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(Math.max(0, at - Date.now()));
}

/** Awaits a promise whose work waits on timers, advancing fake time until it settles. */
export async function settled<T>(promise: Promise<T>, { step = 50, within = 120_000 } = {}): Promise<T> {
    const state = { done: false };
    const watched = promise.finally(() => {
        state.done = true;
    });
    for (let waited = 0; waited < within; waited += step) {
        if (state.done) {
            break;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- time moves one step at a time
        await vi.advanceTimersByTimeAsync(step);
    }
    return watched;
}

/** Refuses a `Get()` that races the watcher thread's pass after `SetDateTill()` or `Reset()`. */
export function guardPassRace(native: FakeLogWatcher) {
    const guard = { racing: false };
    const { SetDateTill, Reset } = native;
    native.SetDateTill = async (date) => {
        guard.racing = true;
        return SetDateTill(date);
    };
    native.Reset = async () => {
        guard.racing = true;
        return Reset();
    };
    const get = native.Get;
    native.Get = async () => {
        if (guard.racing) {
            throw new Error("Get() raced the watcher thread's pass");
        }
        return get();
    };
    /** The reader's wait: long enough, and the watcher thread has made its pass. */
    return async (ms: number) => {
        native.calls.push({ method: 'sleep', args: [ms] });
        if (ms >= READ_PASS_WAIT_MS) {
            native.pass();
            guard.racing = false;
        }
    };
}
