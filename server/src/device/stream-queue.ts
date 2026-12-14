/**
 * One request at a time per device, and the numbering rules of a batch.
 *
 * A desktop retries a request whose reply it lost, and the retry can arrive
 * while the first attempt is still working through its events. Run side by
 * side, the two would process the same events twice or see `lastN` move under
 * them. So each device's `hello`, batches and seat actions wait for the
 * request before them, then answer from the `lastN` it left. (A device sends on
 * one stream at a time, so this is also one request at a time per stream.)
 *
 * A batch's events are numbered `first`, `first + 1`, … . Against the stream's
 * `lastN`:
 *
 * - `first = lastN + 1`: every event is processed;
 * - `first ≤ lastN`, an overlap: a retry. The events already processed are skipped and the rest processed;
 * - `first > lastN + 1`, a gap, or a stream the server does not know: the server has lost state (a restore, an import),
 *   so it answers `restart` and the desktop replays from its log on a new stream.
 *
 * The device's record (`lastN`, the cursor, the replay context) is saved after
 * each event, not once per batch: a server killed mid-batch would otherwise
 * run every event before the kill a second time when the desktop resends them,
 * and a live line is not checked against the cursor. A kill between an event's
 * last statement and its save still runs that one event again; its rows are
 * kept once by the tables' unique keys.
 */
import type { DeviceBatchReplyType, DeviceBatchType } from '../../../shared/protocol/device.ts';
import type { DeviceRegistry } from './registry.ts';
import type { Seat } from './seat.ts';
import type { EventSink } from './sink.ts';

export class StreamQueue {
    #tails = new Map<string, Promise<unknown>>();

    /** Runs `fn` after every earlier call for the same key has settled, whether it succeeded or not. */
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.#tails.get(key) ?? Promise.resolve();
        const result = previous.then(fn, fn);
        const tail = result.then(
            () => undefined,
            () => undefined
        );
        this.#tails.set(key, tail);
        void tail.then(() => {
            if (this.#tails.get(key) === tail) {
                this.#tails.delete(key);
            }
        });
        return result;
    }
}

export type BatchResult =
    | { status: 200; body: DeviceBatchReplyType }
    | { status: 400; body: { ok: false; error: string; index?: number; reason?: 'invalid-event' | 'misnumbered' } }
    | { status: 500; body: { ok: false; error: string; acked: number } };

export type BatchDeps = {
    registry: DeviceRegistry;
    seat: Seat;
    sink: EventSink;
    now?: () => number;
};

/** Processes one batch. Run it inside the device's turn of a `StreamQueue`. */
export async function processBatch(batch: DeviceBatchType, deps: BatchDeps): Promise<BatchResult> {
    const misnumbered = batch.events.findIndex((event, index) => event.n !== batch.first + index);
    if (misnumbered !== -1) {
        return {
            status: 400,
            body: {
                ok: false,
                error: `Event ${misnumbered} is numbered ${batch.events[misnumbered].n}, not ${batch.first + misnumbered}`,
                index: misnumbered,
                reason: 'misnumbered'
            }
        };
    }
    await deps.registry.load();
    const device = deps.registry.get(batch.deviceId);
    if (device === undefined) {
        return { status: 200, body: { restart: true } };
    }
    device.lastContact = (deps.now ?? Date.now)();
    device.gameRunning = batch.gameRunning;
    device.steamVRRunning = batch.steamVRRunning;
    if (device.stream !== batch.stream || batch.first > device.lastN + 1) {
        await deps.registry.save(device);
        return { status: 200, body: { restart: true } };
    }
    if (batch.events.length > 0) {
        device.nextN = Math.max(device.nextN, batch.first + batch.events.length);
    }
    if (deps.seat.admit(device.id) === 'wait') {
        // Nothing is processed while another device plays, but its state is kept: it is the game state now.
        // Only a time that goes with the game state the batch reports now: a replayed state event can be an earlier game's.
        const newestState = batch.events.findLast((event) => event.kind === 'state');
        if (newestState?.kind === 'state') {
            device.stateAt = newestState.gameRunning === batch.gameRunning ? newestState.at : null;
        }
        await deps.registry.save(device);
        return { status: 200, body: { acked: device.lastN, wait: true } };
    }
    if (batch.events.length === 0) {
        await deps.sink.keepAlive(device);
        await deps.registry.save(device);
        return { status: 200, body: { acked: device.lastN } };
    }
    let waiting = false;
    let failure: unknown = null;
    /** Whether the record has changes not saved yet: the contact, or an event that did not finish */
    let unsaved = true;
    try {
        for (const event of batch.events) {
            if (event.n <= device.lastN) {
                continue;
            }
            unsaved = true;
            // oxlint-disable-next-line eslint/no-await-in-loop -- events are processed in number order, one at a time
            if ((await deps.sink.handle(device, event)) === 'wait') {
                waiting = true;
                break;
            }
            device.lastN = event.n;
            // oxlint-disable-next-line eslint/no-await-in-loop -- saved before the next event runs
            await deps.registry.save(device);
            unsaved = false;
        }
    } catch (err) {
        failure = err;
    } finally {
        // What was processed stays acknowledged even when a later event failed.
        const nextN = Math.max(device.nextN, device.lastN + 1);
        if (unsaved || nextN !== device.nextN) {
            device.nextN = nextN;
            await deps.registry.save(device);
        }
    }
    if (failure !== null) {
        const error =
            failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : 'Device event failed';
        return { status: 500, body: { ok: false, error, acked: device.lastN } };
    }
    return { status: 200, body: waiting ? { acked: device.lastN, wait: true } : { acked: device.lastN } };
}
