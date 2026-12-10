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
 * **A line and its place in the stream are stored together.** A line's
 * statements, its cursor, its context and its number as the stream's `lastN`
 * are one transaction (`Gateway.runInTransaction`; upstream's own `BEGIN` and
 * `COMMIT` become a savepoint inside it), so a server killed part-way through a
 * line stores none of it and runs it again in full, and one killed after it
 * never runs it again. Rows and messages to clients wait for the commit; what
 * leaves the server before it (an alert, a lookup started) can happen again
 * when the line runs again. A rolled-back line puts upstream's memory it
 * changed back as it was (`saveMemory`), so a retry stores what the attempt
 * lost. A line awaits no network request inside its transaction: the VRChat
 * lookups it causes are started without waiting, and its outside request
 * (upstream's YouTube title lookup) is made before the transaction opens
 * (`prefetch`) and answered inside from what the request layer remembered.
 *
 * - **Replayed lines** (`replay: true`, read again from the log after a restart or a new stream) are dropped when older
 *   than the cursor's second, or in that second and already counted there. Live lines are never compared with a time,
 *   so a clock change on the device cannot drop them.
 * - **Type classes** (`types.ts`): a device-only type is read, not passed on; `vrc-quit` ends the device's play.
 * - **Notifications.** A `notification` line and a `notification-log` event go to upstream's game-log notification source
 *   (`handleGameLogNotification`), which records when the game received each one and recovers an invite the pipeline
 *   never delivered. They move `n`; only the line moves the cursor. Until the server has signed in to VRChat the source
 *   does nothing, so a notification is answered `wait` and stays in the device's outbox, with what follows it.
 * - **An open session is the server's game.** When the device's session opens (`server/src/device/session.ts`), the
 *   server clears `lastLocation` without writing, ends nothing at the start's time, runs upstream's game-running flow
 *   and sets the times it takes from its own clock to the device's; then it seeds the instance (`seed.ts`): from the
 *   replay context, from the stored rows (`rebuild.ts`), or not at all. While the session is open its lines run in the
 *   shared stores with upstream's live location, as upstream's live path does, and the API path writes no world joins
 *   of its own. A close runs the reset and game-running flows stamped with the close's time, and records the session
 *   length to that time.
 * - **Sessions in the replay context.** With no session open, each line runs in the device's replay context
 *   (`replay-context.ts`), with the pipeline's frames held and the server's own game state left as it is, so nothing
 *   else the server runs meanwhile sees the device's state. The context follows the device's plays itself: a world
 *   change (a `location` line, or the travel line before it) ends the last instance as upstream's live path does, its
 *   "left" rows and its time stamped with the line's time; a play ends at a replayed `vrc-quit` line and at a new log
 *   file (stamped with the old file's last line), at the game reported stopped (stamped with the device's time) and at
 *   an `initial` event reporting it stopped (stamped with the last line). An end with no location clears the context
 *   without writing. A new log file among replayed lines also closes the device's session.
 * - **API world joins replaced.** Each world join a line writes opens a visit, kept with the context, that ends at the
 *   device's next world join, a `vrc-quit` line, a new log file or the game stopped; then the world joins the API path
 *   wrote for the same visit are deleted (`api-row-cleanup.ts`), in the scope of the line or close that ended it.
 * - **A line that throws** (upstream code on content another player can influence) is stored as a dead letter of kind
 *   `threw`, logged, counted and acknowledged; what it wrote is rolled back, and the next line starts from the context,
 *   or the session's shared state, as it was before it. The dead letter and the line's place in the stream are stored
 *   together.
 * - **A full second.** A line past the 1,000 the cursor can count in one second is stored as a dead letter of kind
 *   `overflow`, unprocessed, and acknowledged. A replay brings it back, and it is set aside again.
 * - **A storage failure** is retried up to five times, from the context as it was before the line, waiting 1 s to 30 s;
 *   then it is stored as a dead letter of kind `storage` and acknowledged. Ingest stops, acknowledging nothing more,
 *   only when the dead letter cannot be stored either.
 *
 * The server is the one writer of game-log rows: what a line writes goes through the commit gate, which pushes each
 * row to clients once it is stored. A desktop's own writes of the same rows are answered empty and never sent.
 */
import { createHash } from 'node:crypto';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { SQLiteContract } from '../db/database.ts';
import type { Gateway } from '../db/gateway.ts';
import { runInScope, Scope, settled } from '../db/scopes.ts';
import type { DeviceEntry } from '../device/registry.ts';
import { rebuildContext, type PlayerResolver } from '../device/rebuild.ts';
import type { DeviceRegistry } from '../device/registry.ts';
import { decideSeed, newestDeviceLocationAt } from '../device/seed.ts';
import type { SessionClose, SessionOpen, Sessions } from '../device/session.ts';
import type { EventSink } from '../device/sink.ts';
import { addDeadLetter, putDevice, type DeadLetterKind, type ReplayContext } from '../device/store.ts';
import { log } from '../log.ts';
import { runAsServer } from '../rpc-caller.ts';
import type { AddGameLogEntry, ParseRawGameLog } from '../upstream/game-log.d.ts';
import type { RunUpdateIsGameRunningFlow, SetIsGameRunning, SetLastSession } from '../upstream/game.d.ts';
import type { RunLastLocationResetFlow } from '../upstream/location.d.ts';
import { createApiRowCleanup } from './api-row-cleanup.ts';
import { runInIngestContext, type IngestContext } from './context.ts';
import { deviceTimeMs, noteEventTime } from './event-clock.ts';
import { liveLocation, replayLocation, type ParsedLine } from './location-rule.ts';
import {
    clearLastLocation,
    emptyReplayContext,
    fromLastLocation,
    inReplayTurn,
    runInReplayContext,
    saveLastLocation,
    toLastLocation,
    type LocationStoreLike
} from './replay-context.ts';
import { DEVICE_ONLY_TYPES } from './types.ts';

/** The most lines one second of a device's cursor may count; a line past it is stored as a dead letter, unprocessed. */
export const MAX_CURSOR_SECOND_LINES = 1000;

/** The waits before each retry of a line whose statements failed. */
export const STORAGE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000];

/** Upstream's game state, which a device's open session drives. */
export type UpstreamGame = {
    runUpdateIsGameRunningFlow: RunUpdateIsGameRunningFlow;
    gameStore: {
        readonly isGameRunning: boolean;
        readonly isSteamVRRunning: boolean;
        /** The flag alone, without the flow: a session restored at start-up */
        setIsGameRunning: SetIsGameRunning;
        setLastSession: SetLastSession;
    };
    /** Upstream's `userStore.currentUser`, whose session times the flow sets from the server's clock */
    currentUser(): Record<string, any> | null | undefined;
    /** Stores the last session's length and end, as upstream's game-stopped flow does */
    storeLastSession(durationMs: number, offlineAt: number): Promise<void>;
    /** What a rebuilt player list needs: who is a friend, user ids by name, lookups, and the stores told */
    players: PlayerResolver & {
        /** Looks up a player the server has not cached, within the lookup budget; not awaited */
        lookUp(userId: string): void;
        /** What upstream's loader does once the player list is in place */
        loaded(): void;
    };
};

/** What ingest calls of upstream's code, loaded once the server's stores exist. */
export type UpstreamIngest = {
    parseRawGameLog: ParseRawGameLog;
    addGameLogEntry: AddGameLogEntry;
    runLastLocationResetFlow: RunLastLocationResetFlow;
    locationStore: LocationStoreLike;
    game: UpstreamGame;
    /** Upstream's "game log disabled" setting, under which a line changes nothing */
    gameLogDisabled?: () => boolean;
    /** The fork's game-log notification source: a notification the game received, from a line or the backfill */
    handleGameLogNotification?: (gameLog: { dt: string; json: string }) => Promise<void> | void;
    /** The signed-in account, whose API world joins a visit from the log may replace */
    currentUserId?: () => string;
    /**
     * Whether the notification source acts on a notification now: it does nothing until the server has signed in to
     * VRChat, so a notification waits, unacknowledged, until then
     */
    notificationsReady?: () => boolean;
    /**
     * Saves upstream's in-memory state a line may change besides `lastLocation` (the video now playing, the last
     * media URLs, the notifications it holds): the returned function puts it back when the line's transaction does
     * not commit, so a retry finds nothing of the attempt and writes its rows again
     */
    saveMemory?: () => () => void;
    /**
     * Makes, before a line's transaction opens, the outside request the line will wait on (upstream's YouTube title
     * lookup), so the request layer answers it inside from what it remembered
     */
    prefetch?: (gameLog: ParsedLine) => Promise<void>;
};

/** How a piece of work runs: in an open session's shared state, or in the device's replay context. */
type RunMode = { live: boolean; extra?: Partial<IngestContext> };

type StateEvent = Extract<DeviceEventType, { kind: 'state' }>;

export type DeviceIngestOptions = {
    sessions: Sessions;
    sql: () => SQLiteContract;
    upstream: () => UpstreamIngest | Promise<UpstreamIngest>;
    holdFrames?: () => void;
    releaseFrames?: () => void;
    retryDelaysMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** Tells clients the game log changed: an API world join was replaced by the log's */
    gamelogChanged?: () => void;
    /** The tolerance on each side of a log visit an API world join is matched in; `VRCX_API_ROW_TOLERANCE_SECONDS` */
    apiRowToleranceMs?: number;
};

export type DeviceIngest = EventSink & {
    keepAlive(device: DeviceEntry): Promise<void>;
    /**
     * At start-up, before the server signs in: a session stored open makes
     * upstream's game running again, without the flow, so a world change the
     * API reports meanwhile writes no row of its own. The session is detached
     * until its device says hello. @returns The device whose session it is
     */
    restoreAtBoot(registry: DeviceRegistry): Promise<DeviceEntry | null>;
    /**
     * Rebuilds a restored session's instance from the stored rows, once the
     * friends list has loaded, and dates the game's start to the session's.
     */
    rebuildSession(device: DeviceEntry): Promise<void>;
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

/**
 * What a line leaves in the device's record, given the context its work left,
 * or null when it was set aside as a dead letter. Run inside the line's
 * transaction, just before the record is saved with it.
 */
type LineEnd = (context: ReplayContext | null) => void;

/** The gateway's transactions, when the writer worker owns the connection; null for a direct connection. */
function transactionsOf(sql: SQLiteContract): Pick<Gateway, 'runInTransaction'> | null {
    const gateway = sql as SQLiteContract & Partial<Pick<Gateway, 'runInTransaction'>>;
    return typeof gateway.runInTransaction === 'function' ? (gateway as Pick<Gateway, 'runInTransaction'>) : null;
}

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
    const ms = deviceTimeMs(dt);
    return ms === null ? null : new Date(Math.floor(ms / 1000) * 1000).toJSON();
}

/** A line's identity within its second: the whole parsed line. */
export function hashLine(item: readonly string[]): string {
    return createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 16);
}

function countOf(hashes: Record<string, number> | null): number {
    return Object.values(hashes ?? {}).reduce((sum, count) => sum + count, 0);
}

/** A state change's work, for the dead letter and the log if it fails: numbered as the device's last event. */
function stateWork(device: DeviceEntry, at: string, gameRunning: boolean): StateEvent {
    return {
        kind: 'state',
        n: device.lastN,
        at,
        initial: false,
        gameRunning,
        steamVRRunning: device.steamVRRunning
    };
}

export function createDeviceIngest(options: DeviceIngestOptions): DeviceIngest {
    const { sessions } = options;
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
    const cleanup = createApiRowCleanup({
        sql: options.sql,
        changed: options.gamelogChanged,
        toleranceMs: options.apiRowToleranceMs
    });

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

    /**
     * What a line may change in the device's record, saved before it runs:
     * the returned function puts it back when the line's transaction does not
     * commit, so a retry starts from the record as it was.
     */
    const snapshotDevice = (device: DeviceEntry) => {
        const { lastN, nextN, cursorSecond, cursorHashes, replayContext } = device;
        const entry = replayed.get(device.id);
        const replay = entry === undefined ? undefined : { ...entry, counts: new Map(entry.counts) };
        return () => {
            Object.assign(device, { lastN, nextN, cursorSecond, cursorHashes, replayContext });
            if (replay === undefined) {
                replayed.delete(device.id);
            } else {
                replayed.set(device.id, replay);
            }
        };
    };

    /** Applies what a line leaves, numbers it as the stream's `lastN`, and saves the record, in the line's scope. */
    const persistLine = async (
        device: DeviceEntry,
        event: DeviceEventType,
        end: LineEnd,
        left: ReplayContext | null
    ) => {
        end(left);
        device.lastN = event.n;
        device.nextN = Math.max(device.nextN, event.n + 1);
        await putDevice(options.sql(), device);
    };

    /**
     * @param end For a line: what it leaves in the device's record, saved in
     *   one transaction with the dead letter
     */
    const storeDeadLetter = async (
        device: DeviceEntry,
        event: DeviceEventType,
        kind: DeadLetterKind,
        err: unknown,
        attempts: number,
        end?: LineEnd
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
        const write = async () => {
            await addDeadLetter(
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
            );
            if (end !== undefined) {
                await persistLine(device, event, end, null);
            }
        };
        const gateway = end === undefined ? null : transactionsOf(options.sql());
        const restoreDevice = end === undefined ? null : snapshotDevice(device);
        try {
            await runAsServer(() =>
                gateway === null ? write() : gateway.runInTransaction(new Scope('interactive'), write)
            );
        } catch (insertErr) {
            restoreDevice?.();
            const stopped = new IngestStopped(insertErr);
            faults.set(device.id, stopped.message);
            log.error(stopped.message, { deviceId: device.id, n: event.n });
            throw stopped;
        }
        deadLetters[kind]++;
    };

    /**
     * Ends the instance installed as `lastLocation`, as upstream's live path
     * does on a world change: a "left" row for each player still there and the
     * location's time, stamped `at`. With no location there is no play to end,
     * and the players a replay added without one are cleared without writing.
     */
    const endInstance = async ({ locationStore, runLastLocationResetFlow }: UpstreamIngest, at: string) => {
        if (!locationStore.lastLocation?.location) {
            locationStore.setLastLocation(toLastLocation(emptyReplayContext()));
            return;
        }
        await runLastLocationResetFlow(at);
    };

    /**
     * Runs work, then waits for every statement it caused: in the device's
     * replay context with the pipeline's frames held, or, for an open
     * session, in the shared state, which is put back as it was if the work
     * fails.
     *
     * Given `end`, the work is a line: its statements and the device's record,
     * with the line's number as `lastN`, are one transaction, and the record in
     * memory is put back as it was if the transaction does not commit.
     *
     * @param file The log file the context is from afterwards
     * @returns The context it left, or how it failed
     */
    const runInDevice = async (
        device: DeviceEntry,
        event: DeviceEventType,
        file: string | null,
        loaded: UpstreamIngest,
        work: () => Promise<void>,
        mode: RunMode,
        end?: LineEnd
    ): Promise<LineOutcome> => {
        const context: IngestContext = {
            deviceId: device.id,
            stream: device.stream ?? '',
            n: event.n,
            replay: event.kind === 'log' ? event.replay : false,
            ...mode.extra
        };
        const scope = new Scope('interactive');
        const gateway = end === undefined ? null : transactionsOf(options.sql());
        const restoreDevice = end === undefined ? null : snapshotDevice(device);
        let threw: unknown = null;
        /** The first of the work's statements to fail, read before a throw rolls the rest back */
        let failedBeforeThrow: unknown = null;
        const guarded = async () => {
            try {
                await work();
            } catch (err) {
                threw = err ?? new Error('The line threw');
                // Once the transaction rolls back, its statements still to run are refused with the throw's error.
                failedBeforeThrow = await settled(scope);
                throw threw;
            }
        };
        let restoreMemory: (() => void) | null = null;
        // The context the work left, read before the transaction commits so the record saved with it holds it.
        const ran = async () => {
            restoreMemory = loaded.saveMemory?.() ?? null;
            await runInIngestContext(context, guarded);
            return fromLastLocation(loaded.locationStore.lastLocation, file);
        };
        const inContext = async (): Promise<ReplayContext> => {
            if (gateway === null) {
                return runAsServer(() => runInScope(scope, ran));
            }
            context.inTransaction = true;
            try {
                return await runAsServer(() =>
                    gateway.runInTransaction(scope, ran, {
                        beforeCommit: (left) => persistLine(device, event, end, left)
                    })
                );
            } finally {
                context.inTransaction = false;
            }
        };
        // The API path writes nothing while a session is open, so a session's line needs no hold.
        if (!mode.live) {
            options.holdFrames?.();
        }
        try {
            let left: ReplayContext | null = null;
            let caught: unknown = null;
            let restore: (() => void) | null = null;
            try {
                if (mode.live) {
                    left = await inReplayTurn(async () => {
                        noteEventTime(event);
                        restore = saveLastLocation(loaded.locationStore);
                        return inContext();
                    });
                } else {
                    left = (await runInReplayContext(loaded.locationStore, device.replayContext, file, inContext))
                        .result;
                }
            } catch (err) {
                caught = err ?? new Error('The line failed');
            } finally {
                // What the work leaves running from here on is not part of it.
                scope.closed = true;
            }
            const settledFailure = await settled(scope);
            const failed = threw !== null ? failedBeforeThrow : settledFailure;
            // A failed statement is a storage failure even when the flow, awaiting it, threw it on; so is a
            // transaction that could not begin or commit.
            let outcome: LineOutcome =
                failed !== null
                    ? { kind: 'storage', err: failed }
                    : threw !== null
                      ? { kind: 'threw', err: threw }
                      : caught !== null
                        ? { kind: 'storage', err: caught }
                        : { kind: 'stored', context: left };
            if (outcome.kind === 'stored' && end !== undefined && gateway === null) {
                // A direct connection stores each statement as it runs: the record follows the line.
                try {
                    await runAsServer(() => persistLine(device, event, end, left));
                } catch (err) {
                    outcome = { kind: 'storage', err };
                }
            }
            if (outcome.kind !== 'stored') {
                restore?.();
                restoreMemory?.();
                restoreDevice?.();
            }
            return outcome;
        } finally {
            if (!mode.live) {
                options.releaseFrames?.();
            }
        }
    };

    /**
     * Runs work as `runInDevice` does, trying a storage failure again from the
     * context as it was before, and storing what still fails as a dead letter.
     *
     * @returns The context the work left, or null when it was set aside
     */
    const runWithRetries = async (
        device: DeviceEntry,
        event: DeviceEventType,
        file: string | null,
        loaded: UpstreamIngest,
        work: () => Promise<void>,
        mode: RunMode = { live: false },
        end?: LineEnd
    ): Promise<ReplayContext | null> => {
        let outcome = await runInDevice(device, event, file, loaded, work, mode, end);
        for (let retry = 0; outcome.kind === 'storage' && retry < retryDelays.length; retry++) {
            log.warn('A device line was not stored; trying again', {
                deviceId: device.id,
                n: event.n,
                message: errorText(outcome.err)
            });
            // oxlint-disable-next-line eslint/no-await-in-loop -- one line at a time, from the context before it
            await sleep(retryDelays[retry]);
            // oxlint-disable-next-line eslint/no-await-in-loop -- one line at a time, from the context before it
            outcome = await runInDevice(device, event, file, loaded, work, mode, end);
        }
        if (outcome.kind === 'stored') {
            return outcome.context;
        }
        await storeDeadLetter(
            device,
            event,
            outcome.kind,
            outcome.err,
            outcome.kind === 'storage' ? retryDelays.length + 1 : 1,
            end
        );
        return null;
    };

    /** Whether a device's lines run as upstream's live path: its session is open and is the server's game. */
    const isLive = (device: DeviceEntry, loaded: UpstreamIngest) =>
        device.sessionOpen && loaded.game.gameStore.isGameRunning;

    const handleLog = async (
        device: DeviceEntry,
        event: Extract<DeviceEventType, { kind: 'log' }>
    ): Promise<'done' | 'wait'> => {
        const [file, dt, type, ...args] = event.item;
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
            await storeDeadLetter(device, event, 'overflow', err, 1, () => {});
            return 'done';
        }
        // A fault from a dead letter that could not be stored clears once a line gets this far again.
        faults.delete(device.id);

        const loaded = await loadUpstream();
        if (loaded.gameLogDisabled?.()) {
            // Upstream returns before the line touches anything. The context stays as the last line processed left
            // it, file and time included, so the play it holds ends where that line was once lines are read again.
            advanceCursor(device, second, hash, event.replay);
            return 'done';
        }
        if (type === 'notification' && loaded.notificationsReady?.() === false) {
            return 'wait';
        }

        const previousFile = device.replayContext?.file ?? null;
        const lineFile = file || previousFile;
        // A new log file is a new launch: the play of the last one is over, as of its last line.
        const newFile = Boolean(file) && previousFile !== null && file !== previousFile;
        const endedAt = device.replayContext?.lastLineAt ?? dt;
        if (newFile && event.replay && device.sessionOpen) {
            await sessions.close(device, { why: 'a new log file', at: endedAt, seen: 'unwatched' });
        }
        const previous = device.replayContext;
        const live = isLive(device, loaded);
        // A replayed quit ends its play; a live one is followed by the game's stop, which ends it at the exact time.
        const quits = type === 'vrc-quit' && event.replay;
        // A notification the game received is the notification source's, not the game-log flow's.
        const notifies = type === 'notification';
        const runs = !DEVICE_ONLY_TYPES.has(type) && !notifies;
        // In a session, a live line from a new file goes on as upstream's live path does; the stop ends the play.
        const endsFile = newFile && !live;
        // The device's visit ends at its next world join, a quit or a new file; only then can the API's be matched.
        const openVisit = previous?.visit ?? null;
        const visitEndsAt = newFile ? endedAt : type === 'location' || type === 'vrc-quit' ? dt : null;
        const closesVisit = openVisit !== null && visitEndsAt !== null;
        /** The location a `location` line wrote its world join for, which opens the next visit */
        let joined: string | null = null;
        const keep = (context: ReplayContext | null, visit: ReplayContext['visit'] = openVisit): ReplayContext => ({
            ...(context ?? emptyReplayContext(lineFile)),
            visit,
            lastLineAt: dt,
            quitAt:
                type === 'vrc-quit' && !event.replay
                    ? dt
                    : newFile || quits || type === 'location'
                      ? null
                      : (previous?.quitAt ?? null)
        });

        if (!runs && !quits && !notifies && !closesVisit && !(endsFile && previous?.location)) {
            device.replayContext = keep(endsFile ? emptyReplayContext(lineFile) : previous);
            advanceCursor(device, second, hash, event.replay);
            return 'done';
        }

        const { parseRawGameLog, addGameLogEntry, locationStore } = loaded;
        const lineWork = async () => {
            if (endsFile) {
                await endInstance(loaded, endedAt);
            }
            if (quits) {
                await endInstance(loaded, dt);
                return;
            }
            if (notifies) {
                await loaded.handleGameLogNotification?.({ dt, json: args[0] });
                return;
            }
            if (!runs) {
                return;
            }
            const gameLog = parseRawGameLog(dt, type, args) as ParsedLine;
            if (type === 'location') {
                joined = gameLog.location ?? '';
            }
            if (live) {
                // Upstream's live path: its own world change ends the instance, at the line's time.
                await addGameLogEntry(gameLog, liveLocation(locationStore.lastLocation));
                return;
            }
            // The location the context holds before the line, moved on by a `location` line as upstream's replay does.
            const location = replayLocation(locationStore.lastLocation?.location, gameLog);
            if (type === 'location' || type === 'location-destination') {
                // A replay's world change ends an instance the desktop's own start-up replay leaves open.
                await endInstance(loaded, dt);
                locationStore.setLastLocation(
                    type === 'location'
                        ? {
                              date: Date.parse(dt),
                              location: gameLog.location ?? '',
                              name: typeof gameLog.worldName === 'string' ? gameLog.worldName : '',
                              playerList: new Map(),
                              friendList: new Map()
                          }
                        : { ...locationStore.lastLocation, location: 'traveling' }
                );
            }
            await addGameLogEntry(gameLog, location);
        };
        const work = async () => {
            joined = null;
            await lineWork();
            if (closesVisit) {
                await cleanup.closeVisit(openVisit, visitEndsAt, loaded.currentUserId?.());
            }
        };
        const end: LineEnd = (context) => {
            if (context !== null) {
                const visit = joined ? { location: joined, from: dt } : visitEndsAt !== null ? null : openVisit;
                device.replayContext = keep(context, visit);
            } else if (endsFile || quits) {
                // The line was set aside, but the play it ended is over all the same.
                device.replayContext = keep(emptyReplayContext(lineFile), null);
            }
            advanceCursor(device, second, hash, event.replay);
        };
        if (runs && loaded.prefetch !== undefined) {
            // Outside the transaction, so the line waits on no request inside it.
            await runInIngestContext(
                { deviceId: device.id, stream: device.stream ?? '', n: event.n, replay: event.replay, prefetch: true },
                () => loaded.prefetch(parseRawGameLog(dt, type, args) as ParsedLine)
            ).catch((err) =>
                log.debug("A device line's request ahead of its transaction failed", { message: errorText(err) })
            );
        }
        await runWithRetries(device, event, lineFile, loaded, work, { live }, end);
        return 'done';
    };

    /**
     * A notification the desktop read from its logs since a date, as upstream's
     * backfill after sign-in reads them. It is not a line of the game log: the
     * cursor stays, the game-log setting does not apply, as it does not to the
     * backfill, and the device's context is left as it is.
     */
    const handleNotificationLog = async (
        device: DeviceEntry,
        event: Extract<DeviceEventType, { kind: 'notification-log' }>
    ) => {
        const [file, dt, , json] = event.item;
        const loaded = await loadUpstream();
        if (loaded.handleGameLogNotification === undefined) {
            return;
        }
        await runWithRetries(
            device,
            event,
            file || (device.replayContext?.file ?? null),
            loaded,
            async () => {
                await loaded.handleGameLogNotification({ dt, json });
            },
            { live: true },
            // It moves `n` only.
            () => {}
        );
    };

    /**
     * Ends the play in the device's context when the game stopped: at the
     * device's time when it saw the stop, or at the last line when an
     * `initial` event finds it stopped, since the device was not watching.
     */
    const endPlayOnStop = async (device: DeviceEntry, event: Extract<DeviceEventType, { kind: 'state' }>) => {
        const context = device.replayContext;
        if (context === null) {
            return;
        }
        const loaded = await loadUpstream();
        if (loaded.gameLogDisabled?.()) {
            // Upstream's game-running flow returns at once with the game log disabled, and ends nothing.
            return;
        }
        const cleared = { ...emptyReplayContext(context.file ?? null), lastLineAt: context.lastLineAt ?? null };
        if (!context.location) {
            device.replayContext = cleared;
            return;
        }
        const at = event.initial ? (context.lastLineAt ?? event.at) : event.at;
        const ended = await runWithRetries(device, event, context.file ?? null, loaded, async () => {
            await endInstance(loaded, at);
            await cleanup.closeVisit(context.visit, at, loaded.currentUserId?.());
        });
        device.replayContext = {
            ...(ended ?? cleared),
            lastLineAt: context.lastLineAt ?? null,
            quitAt: null,
            visit: null
        };
    };

    /**
     * Installs the instance rebuilt from the stored rows as `lastLocation`, and does what upstream's loader does.
     *
     * @returns The visit the rebuilt instance is, or null
     */
    const installRebuilt = async (device: DeviceEntry, loaded: UpstreamIngest, file: string | null) => {
        const { players } = loaded.game;
        const rebuilt = await rebuildContext(options.sql(), device.cursorSecond, players, file);
        if (rebuilt === null) {
            return null;
        }
        loaded.locationStore.setLastLocation(toLastLocation(rebuilt));
        for (const player of rebuilt.players as { userId?: string }[]) {
            if (player.userId) {
                players.lookUp(player.userId);
            }
        }
        players.loaded();
        return rebuilt.visit ?? null;
    };

    /**
     * A session opened: the server's game is running from the start's time,
     * in the instance the seed decision chooses. Upstream's game-running flow
     * takes the time from the server's clock; the session's start is set to
     * the device's after it.
     */
    const openGame = async (device: DeviceEntry, open: SessionOpen) => {
        const context = device.replayContext;
        const decision = await decideSeed({ context, initial: open.initial, at: open.at }, () =>
            runAsServer(() => newestDeviceLocationAt(options.sql(), device.cursorSecond))
        );
        device.seed = decision;
        log.info('Device session seeded', { deviceId: device.id, ...decision });
        const file = context?.file ?? null;
        const lastLineAt = context?.lastLineAt ?? null;
        const loaded = await loadUpstream();
        if (loaded.gameLogDisabled?.()) {
            // Upstream's game-running flow changes nothing with the game log disabled: the lines stay a replay.
            if (decision.rule === 'nothing' && context !== null) {
                device.replayContext = { ...emptyReplayContext(file), lastLineAt };
            }
            return;
        }
        const { game, locationStore } = loaded;
        let visit = decision.rule === 'context' ? (context?.visit ?? null) : null;
        const started = await runWithRetries(
            device,
            stateWork(device, open.at, true),
            file,
            loaded,
            async () => {
                // An earlier play's instance must not be ended by this one: cleared, not reset. Its visit ended by
                // its last line.
                if (decision.rule === 'nothing' && lastLineAt !== null) {
                    await cleanup.closeVisit(context?.visit, lastLineAt, loaded.currentUserId?.());
                }
                clearLastLocation(locationStore);
                await loaded.runLastLocationResetFlow(open.at);
                await game.runUpdateIsGameRunningFlow(true, open.steamVRRunning);
                const at = Date.parse(open.at);
                const user = game.currentUser();
                if (user && Number.isFinite(at)) {
                    user.$online_for = at;
                    user.$previousAvatarSwapTime = at;
                }
                if (decision.rule === 'context') {
                    locationStore.setLastLocation(toLastLocation(context));
                } else if (decision.rule === 'database') {
                    visit = await installRebuilt(device, loaded, file);
                }
            },
            { live: true }
        );
        device.replayContext = {
            ...(started ?? emptyReplayContext(file)),
            lastLineAt,
            quitAt: null,
            visit: started === null ? null : visit
        };
    };

    /**
     * A session closed: the instance ends and the game stops at the close's
     * time, and the session's length is measured to it rather than to the
     * server's clock. A close the server stamped records its "left" rows.
     */
    const closeGame = async (device: DeviceEntry, close: SessionClose) => {
        const loaded = await loadUpstream();
        const { game } = loaded;
        // With the game log disabled upstream's flow changes nothing; a session opened then never ran the game.
        if (!game.gameStore.isGameRunning || loaded.gameLogDisabled?.()) {
            return;
        }
        const context = device.replayContext;
        const file = context?.file ?? null;
        const at = Date.parse(close.at);
        // Read before the flow, which clears it. A session restored without a signed-in user has only its stored start.
        const onlineFor = game.currentUser()?.$online_for;
        const startedAt =
            typeof onlineFor === 'number' && onlineFor > 0 ? onlineFor : Date.parse(device.sessionStartedAt ?? '');
        const swappedAt = game.currentUser()?.$previousAvatarSwapTime;
        await runWithRetries(
            device,
            stateWork(device, close.at, false),
            file,
            loaded,
            async () => {
                // Upstream counts the current avatar's wear time to `Date.now()` (`addAvatarWearTime`): moved by the
                // close's lateness, so a stop processed after an outage counts to the close's time, not the server's.
                const wearer = game.currentUser();
                if (wearer && typeof swappedAt === 'number' && swappedAt > 0 && Number.isFinite(at)) {
                    wearer.$previousAvatarSwapTime = swappedAt + (Date.now() - at);
                }
                await loaded.runLastLocationResetFlow(close.at);
                await cleanup.closeVisit(context?.visit, close.at, loaded.currentUserId?.());
                // Its own reset finds the instance ended already, and writes nothing.
                await game.runUpdateIsGameRunningFlow(false, device.steamVRRunning);
                if (!Number.isFinite(at)) {
                    return;
                }
                if (Number.isFinite(startedAt) && startedAt > 0) {
                    game.gameStore.setLastSession(at - startedAt, at);
                    await game.storeLastSession(at - startedAt, at);
                }
                const user = game.currentUser();
                if (user) {
                    user.$offline_for = at;
                }
            },
            { live: true, extra: { serverClose: close.seen === 'server' } }
        );
        device.replayContext = { ...emptyReplayContext(file), lastLineAt: context?.lastLineAt ?? null, visit: null };
    };

    sessions.useGame({
        opened: openGame,
        closed: closeGame,
        async attached(device, event) {
            const loaded = await loadUpstream();
            const { game } = loaded;
            if (!isLive(device, loaded) || game.gameStore.isSteamVRRunning === event.steamVRRunning) {
                return;
            }
            await runWithRetries(
                device,
                event,
                device.replayContext?.file ?? null,
                loaded,
                () => game.runUpdateIsGameRunningFlow(true, event.steamVRRunning),
                { live: true }
            );
        }
    });

    return {
        deadLetters,

        faultOf(deviceId) {
            return faults.get(deviceId) ?? null;
        },

        async keepAlive(device) {
            await sessions.onKeepAlive(device);
        },

        async restoreAtBoot(registry) {
            await registry.load();
            const holder = sessions.seat.holder();
            if (holder === null) {
                return null;
            }
            // Detached until the device says hello.
            holder.lastContact = null;
            const loaded = await loadUpstream();
            if (!loaded.gameLogDisabled?.()) {
                loaded.game.gameStore.setIsGameRunning(true);
            }
            log.info('Device session restored at start-up', { deviceId: holder.id, name: holder.name });
            return holder;
        },

        async rebuildSession(device) {
            const loaded = await loadUpstream();
            if (!isLive(device, loaded)) {
                return;
            }
            const file = device.replayContext?.file ?? null;
            let visit: ReplayContext['visit'] = null;
            const rebuilt = await runWithRetries(
                device,
                stateWork(device, new Date(now()).toJSON(), true),
                file,
                loaded,
                async () => {
                    clearLastLocation(loaded.locationStore);
                    // The saved context says whether the session was in an instance at its last processed line. One
                    // that was not (it opened with no instance, or its play ended) has none to rebuild: the newest
                    // stored location is an earlier play's, whose "left" rows a close stamped after the cursor.
                    if (device.replayContext?.location) {
                        visit = await installRebuilt(device, loaded, file);
                    }
                    // The game started when the session did, not when the server came back.
                    const startedAt = Date.parse(device.sessionStartedAt ?? '');
                    const user = loaded.game.currentUser();
                    if (user && Number.isFinite(startedAt)) {
                        user.$online_for = startedAt;
                        user.$previousAvatarSwapTime = startedAt;
                    }
                },
                { live: true }
            );
            if (rebuilt !== null) {
                // A visit stored with the context, or one it ended (null), stands; only a context from before visits
                // were kept, which has none at all, takes the rebuilt instance's.
                device.replayContext = {
                    ...device.replayContext,
                    ...rebuilt,
                    visit: device.replayContext?.visit === undefined ? visit : device.replayContext.visit
                };
            }
            log.info('Device session instance rebuilt', {
                deviceId: device.id,
                location: loaded.locationStore.lastLocation?.location ?? '',
                players: loaded.locationStore.lastLocation?.playerList?.size ?? 0
            });
        },

        async handle(device, event) {
            if (event.kind !== 'state') {
                // A session opened by another device while this one's batch was under way: the rest waits for it.
                const holder = sessions.seat.holder();
                if (holder !== null && holder.id !== device.id) {
                    return 'wait';
                }
            }
            if (event.kind === 'log') {
                return handleLog(device, event);
            }
            if (event.kind === 'notification-log') {
                if ((await loadUpstream()).notificationsReady?.() === false) {
                    return 'wait';
                }
                await handleNotificationLog(device, event);
                return 'done';
            }
            const outcome = await sessions.onState(device, event);
            if (outcome.result === 'wait') {
                return 'wait';
            }
            if (!event.gameRunning) {
                // A play in the replay context, with no session open, ends here; a session's ended as it closed.
                await endPlayOnStop(device, event);
            }
            return 'done';
        }
    };
}
