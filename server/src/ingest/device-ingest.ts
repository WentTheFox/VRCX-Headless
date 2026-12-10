/**
 * Device ingest: the sink a device's events reach once the stream has put
 * them in order (`server/src/device/stream-queue.ts`), one at a time per
 * device, never two at once.
 *
 * A `log` event is one parsed line of the device's VRChat log. The server
 * parses it with upstream's `parseRawGameLog` and runs upstream's
 * `addGameLogEntry` on it itself, not upstream's live queue, whose promise
 * resolves whether the row was stored or not. The line is acknowledged once
 * every statement it caused has settled, and then the device's cursor moves:
 * the newest second processed, and how many times each line, by hash, was
 * processed in that second.
 *
 * - **Replayed lines** (`replay: true`, read again from the log after a restart or a new stream) are dropped when older
 *   than the cursor's second, or in that second and already counted there. Live lines are never compared with a time,
 *   so a clock change on the device cannot drop them.
 * - **Type classes** (`types.ts`): a device-only type is read, not passed on; `vrc-quit` ends the device's play.
 *   `notification` lines and `notification-log` events move `n` only: the desktop still writes them.
 * - **The device's game state.** Each line runs in the device's replay context (`replay-context.ts`), with the pipeline's
 *   frames held and upstream's `isGameRunning` set, for that line only, to the device's game state as its `state`
 *   events report it, as the desktop runs it: with the game running a world change ends the last instance (its "left"
 *   rows and its time) and the store's location is passed on; with it stopped the location is carried from line to
 *   line, as upstream's start-up replay does. A change of game state ends the device's play as the desktop's
 *   game-running flow does, with an empty context. The desktop's rows of that end are stamped with its own clock, so
 *   the dry run counts them as explained until the server closes sessions itself.
 * - **A line that throws** (upstream code on content another player can influence) is stored as a dead letter of kind
 *   `threw`, logged, counted and acknowledged; the next line starts from the context as it was before it.
 * - **A full second.** A line past the 1,000 the cursor can count in one second is stored as a dead letter of kind
 *   `overflow`, unprocessed, and acknowledged. A replay brings it back, and it is set aside again.
 * - **A storage failure** is retried up to five times, from the context as it was before the line, waiting 1 s to 30 s;
 *   then it is stored as a dead letter of kind `storage` and acknowledged. Ingest stops, acknowledging nothing more,
 *   only when the dead letter cannot be stored either.
 * - **Dry run.** While the desktop is still the writer of game-log rows, lines run as a dry run (`dry-run.ts`): rows are
 *   computed and compared with the desktop's, and none is stored.
 */
import { createHash } from 'node:crypto';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { SQLiteContract } from '../db/database.ts';
import { DryRunWriteRefused } from '../db/gateway.ts';
import { runInScope, Scope, settled } from '../db/scopes.ts';
import type { DeviceEntry } from '../device/registry.ts';
import type { Seat } from '../device/seat.ts';
import { createStateSink, type EventSink } from '../device/sink.ts';
import { addDeadLetter, type DeadLetterKind, type ReplayContext } from '../device/store.ts';
import { log } from '../log.ts';
import { runAsServer } from '../rpc-caller.ts';
import type { AddGameLogEntry, ParseRawGameLog } from '../upstream/game-log.d.ts';
import { runInIngestContext, type IngestContext } from './context.ts';
import { dryRunComparator, type DryRunComparator } from './dry-run.ts';
import { liveLocation, replayLocation, type ParsedLine } from './location-rule.ts';
import { emptyReplayContext, runInReplayContext, type LocationStoreLike } from './replay-context.ts';
import { DEVICE_ONLY_TYPES } from './types.ts';

/** The most lines one second of a device's cursor may count; a line past it is stored as a dead letter, unprocessed. */
export const MAX_CURSOR_SECOND_LINES = 1000;

/** The waits before each retry of a line whose statements failed. */
export const STORAGE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000];

/** The part of upstream's game store a line reads. */
export type GameStoreLike = { isGameRunning: boolean; setIsGameRunning(value: boolean): void };

/** What ingest calls of upstream's code, loaded once the server's stores exist. */
export type UpstreamIngest = {
    parseRawGameLog: ParseRawGameLog;
    addGameLogEntry: AddGameLogEntry;
    locationStore: LocationStoreLike;
    gameStore: GameStoreLike;
};

export type DeviceIngestOptions = {
    seat: Seat;
    sql: () => SQLiteContract;
    upstream: () => UpstreamIngest | Promise<UpstreamIngest>;
    /** Compute and compare rows without storing them; true while the desktop is the writer */
    dryRun?: boolean;
    comparator?: () => DryRunComparator | null;
    holdFrames?: () => void;
    releaseFrames?: () => void;
    retryDelaysMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
};

export type DeviceIngest = EventSink & {
    /** Why a device's events are refused, or null. */
    faultOf(deviceId: string): string | null;
    /** Lines stored as dead letters since the server started, by kind. */
    readonly deadLetters: Record<DeadLetterKind, number>;
};

/** Thrown when a dead letter cannot be stored: ingest stops, and the device keeps its events. */
export class IngestStopped extends Error {
    constructor(cause: unknown) {
        super(`Device ingest stopped: a dead letter could not be stored (${errorText(cause)})`, { cause });
        this.name = 'IngestStopped';
    }
}

type LineOutcome = { kind: 'stored'; context: ReplayContext } | { kind: DeadLetterKind; err: unknown };

const DEAD_LETTER_MESSAGES: Record<DeadLetterKind, string> = {
    threw: 'A device line threw; stored as a dead letter',
    storage: 'A device line was not stored',
    overflow: 'A device line was set aside: its second holds too many lines'
};

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** A log line's time to the second, as an ISO time; LogWatcher's times carry a zone, the fixtures' do not. */
export function secondOf(dt: unknown): string | null {
    if (typeof dt !== 'string' || dt === '') {
        return null;
    }
    const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(dt) ? dt : `${dt}Z`);
    return Number.isNaN(ms) ? null : new Date(Math.floor(ms / 1000) * 1000).toJSON();
}

/** A line's identity within its second: the whole parsed line. */
export function hashLine(item: readonly string[]): string {
    return createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 16);
}

/** Runs `fn` with upstream's `isGameRunning` set to `running`, and puts the server's own value back after. */
async function underGameState<T>(gameStore: GameStoreLike, running: boolean, fn: () => Promise<T>): Promise<T> {
    const shared = gameStore.isGameRunning;
    if (shared !== running) {
        gameStore.setIsGameRunning(running);
    }
    try {
        return await fn();
    } finally {
        if (gameStore.isGameRunning !== shared) {
            gameStore.setIsGameRunning(shared);
        }
    }
}

function countOf(hashes: Record<string, number> | null): number {
    return Object.values(hashes ?? {}).reduce((sum, count) => sum + count, 0);
}

export function createDeviceIngest(options: DeviceIngestOptions): DeviceIngest {
    const stateSink = createStateSink(options.seat);
    const dryRun = options.dryRun ?? true;
    const comparator = options.comparator ?? dryRunComparator;
    const retryDelays = options.retryDelaysMs ?? STORAGE_RETRY_DELAYS_MS;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = options.now ?? Date.now;
    const faults = new Map<string, string>();
    const deadLetters: Record<DeadLetterKind, number> = { threw: 0, storage: 0, overflow: 0 };
    /**
     * Per device, how many of each line the current replay has matched against
     * the cursor's second. Kept in memory: a restart starts a fresh replay.
     */
    const replayed = new Map<string, { stream: string | null; second: string | null; counts: Map<string, number> }>();
    let upstream: Promise<UpstreamIngest> | null = null;

    const loadUpstream = () => {
        upstream ??= Promise.resolve(options.upstream()).catch((err) => {
            upstream = null;
            throw err;
        });
        return upstream;
    };

    const matchedInReplay = (device: DeviceEntry) => {
        let entry = replayed.get(device.id);
        if (entry === undefined || entry.stream !== device.stream || entry.second !== device.cursorSecond) {
            entry = { stream: device.stream, second: device.cursorSecond, counts: new Map() };
            replayed.set(device.id, entry);
        }
        return entry.counts;
    };

    /** Whether a replayed line is one the server has processed already. */
    const alreadyProcessed = (device: DeviceEntry, second: string, hash: string): boolean => {
        if (device.cursorSecond === null || second > device.cursorSecond) {
            return false;
        }
        if (second < device.cursorSecond) {
            return true;
        }
        const matched = matchedInReplay(device);
        const seen = matched.get(hash) ?? 0;
        if (seen < (device.cursorHashes?.[hash] ?? 0)) {
            matched.set(hash, seen + 1);
            return true;
        }
        return false;
    };

    /**
     * Moves the cursor past a line. A line older than the cursor's second does
     * not move it back. A replayed line processed here is one the replay has
     * matched, so a later copy in the same replay is counted against it; a
     * live line is not, so the replay that brings it again drops it.
     */
    const advanceCursor = (device: DeviceEntry, second: string | null, hash: string, replay: boolean) => {
        if (second === null) {
            return;
        }
        if (device.cursorSecond === null || second > device.cursorSecond) {
            device.cursorSecond = second;
            device.cursorHashes = { [hash]: 1 };
            replayed.set(device.id, { stream: device.stream, second, counts: new Map(replay ? [[hash, 1]] : []) });
            return;
        }
        if (second === device.cursorSecond) {
            const hashes = { ...device.cursorHashes };
            hashes[hash] = (hashes[hash] ?? 0) + 1;
            device.cursorHashes = hashes;
            if (replay) {
                const matched = matchedInReplay(device);
                matched.set(hash, (matched.get(hash) ?? 0) + 1);
            }
        }
    };

    const storeDeadLetter = async (
        device: DeviceEntry,
        event: DeviceEventType,
        kind: DeadLetterKind,
        err: unknown,
        attempts: number
    ) => {
        const item = event.kind === 'state' ? null : event.item;
        log.warn(DEAD_LETTER_MESSAGES[kind], {
            deviceId: device.id,
            n: event.n,
            file: item?.[0] ?? null,
            at: item?.[1] ?? null,
            type: item?.[2] ?? null,
            attempts,
            message: errorText(err)
        });
        try {
            await runAsServer(() =>
                addDeadLetter(
                    options.sql(),
                    {
                        deviceId: device.id,
                        stream: device.stream,
                        n: event.n,
                        line: item,
                        kind,
                        error: errorText(err),
                        attempts
                    },
                    now()
                )
            );
        } catch (insertErr) {
            const stopped = new IngestStopped(insertErr);
            faults.set(device.id, stopped.message);
            log.error(stopped.message, { deviceId: device.id, n: event.n });
            throw stopped;
        }
        deadLetters[kind]++;
    };

    /**
     * Runs one line in the device's replay context, then waits for every
     * statement it caused.
     *
     * @returns The context it left, or how it failed
     */
    const runLine = async (
        device: DeviceEntry,
        event: Extract<DeviceEventType, { kind: 'log' }>,
        { parseRawGameLog, addGameLogEntry, locationStore, gameStore }: UpstreamIngest
    ): Promise<LineOutcome> => {
        const [file, dt, type, ...args] = event.item;
        const context: IngestContext = {
            deviceId: device.id,
            stream: device.stream ?? '',
            n: event.n,
            replay: event.replay,
            dryRun,
            item: event.item
        };
        const scope = new Scope('interactive');
        const running = device.replayContext?.gameRunning === true;
        let carried = '';
        options.holdFrames?.();
        try {
            let ran: { context: ReplayContext } | null = null;
            let threw: unknown = null;
            try {
                ran = await runInReplayContext(locationStore, device.replayContext, file || null, () =>
                    underGameState(gameStore, running, () =>
                        runAsServer(() =>
                            runInScope(scope, () =>
                                runInIngestContext(context, async () => {
                                    const gameLog = parseRawGameLog(dt, type, args) as ParsedLine;
                                    carried = replayLocation(device.replayContext?.location, gameLog);
                                    await addGameLogEntry(
                                        gameLog,
                                        running ? liveLocation(locationStore.lastLocation) : carried
                                    );
                                })
                            )
                        )
                    )
                );
            } catch (err) {
                threw = err ?? new Error('The line threw');
            } finally {
                // What the line leaves running from here on is not part of it.
                scope.closed = true;
            }
            const failed = await settled(scope);
            // A failed statement is a storage failure even when the flow, awaiting it, threw it on. A refused write of
            // a dry run is logged where it was refused; it is neither.
            if (failed !== null && !(failed instanceof DryRunWriteRefused)) {
                return { kind: 'storage', err: failed };
            }
            if (threw !== null) {
                return { kind: 'threw', err: threw };
            }
            if (running) {
                return { kind: 'stored', context: { ...ran.context, gameRunning: true } };
            }
            // With the game stopped the location is carried from line to line, as upstream's start-up replay does.
            return { kind: 'stored', context: { ...ran.context, location: carried, gameRunning: false } };
        } finally {
            options.releaseFrames?.();
        }
    };

    const handleLog = async (
        device: DeviceEntry,
        event: Extract<DeviceEventType, { kind: 'log' }>
    ): Promise<'done' | 'wait'> => {
        const [file, dt, type] = event.item;
        const second = secondOf(dt);
        const hash = hashLine(event.item);
        if (event.replay && second !== null && alreadyProcessed(device, second, hash)) {
            return 'done';
        }
        if (
            second !== null &&
            second === device.cursorSecond &&
            countOf(device.cursorHashes) >= MAX_CURSOR_SECOND_LINES
        ) {
            // Refusing it would hold the device's stream on this line for good: it is set aside instead, and the
            // cursor's second keeps the count it has.
            const err = new Error(`More than ${MAX_CURSOR_SECOND_LINES} lines in the second ${second}`);
            await storeDeadLetter(device, event, 'overflow', err, 1);
            return 'done';
        }
        // A fault from a dead letter that could not be stored clears once a line gets this far again.
        faults.delete(device.id);

        const previousFile = device.replayContext?.file ?? null;
        if (file && previousFile !== null && file !== previousFile) {
            // A new log file is a new launch: the play of the last one is over.
            comparator()?.closePlay(device.id);
        }
        if (type === 'vrc-quit') {
            comparator()?.closePlay(device.id);
        }
        if (DEVICE_ONLY_TYPES.has(type) || type === 'notification') {
            advanceCursor(device, second, hash, event.replay);
            return 'done';
        }

        const loaded = await loadUpstream();
        let outcome = await runLine(device, event, loaded);
        for (let retry = 0; outcome.kind === 'storage' && retry < retryDelays.length; retry++) {
            log.warn('A device line was not stored; trying again', {
                deviceId: device.id,
                n: event.n,
                message: errorText(outcome.err)
            });
            // oxlint-disable-next-line eslint/no-await-in-loop -- one line at a time, from the context before it
            await sleep(retryDelays[retry]);
            // oxlint-disable-next-line eslint/no-await-in-loop -- one line at a time, from the context before it
            outcome = await runLine(device, event, loaded);
        }
        if (outcome.kind === 'stored') {
            device.replayContext = outcome.context;
        } else {
            // The context stays as it was before the line.
            await storeDeadLetter(
                device,
                event,
                outcome.kind,
                outcome.err,
                outcome.kind === 'storage' ? retryDelays.length + 1 : 1
            );
        }
        advanceCursor(device, second, hash, event.replay);
        return 'done';
    };

    return {
        deadLetters,

        faultOf(deviceId) {
            return faults.get(deviceId) ?? null;
        },

        async handle(device, event) {
            if (event.kind === 'log') {
                return handleLog(device, event);
            }
            if (event.kind === 'notification-log') {
                // The desktop writes notifications itself.
                return 'done';
            }
            const wasRunning = device.replayContext?.gameRunning === true;
            const result = await stateSink.handle(device, event);
            if (result === 'done' && event.gameRunning !== wasRunning) {
                // As the desktop's game-running flow: the last instance ends, at the desktop's clock.
                comparator()?.noteSessionEnd(device.id, device.replayContext);
                device.replayContext = {
                    ...emptyReplayContext(device.replayContext?.file ?? null),
                    gameRunning: event.gameRunning
                };
            }
            if (!event.gameRunning) {
                comparator()?.closePlay(device.id);
            }
            return result;
        }
    };
}
