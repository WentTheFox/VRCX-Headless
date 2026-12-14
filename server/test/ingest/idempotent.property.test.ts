/**
 * Whatever a device sends again, the server processes each line once, but
 * for the one a kill interrupted. For a stream of recorded-style events
 * (world changes, joins and leaves, events, videos, identical lines in one
 * second, `vrc-quit`, a new log file, the game started and stopped), any
 * prefix of it sent twice stores the same game-log rows as the prefix sent
 * once, with the server restarting cleanly at one point and interrupted at
 * another. A resend on the same stream is skipped by the stream's last
 * number, a resend as a replay on a new stream by the cursor.
 *
 * Each server is a process of its own over the database file, and a kill
 * closes it without waiting. The interruption lands on any event after the
 * clean restart, a line or a game started or stopped, at one of four points:
 *
 * - `mid-line`: the process dies at the event's first write, before it is stored (at its save, if it writes nothing: a
 *   game started);
 * - `before-save`: the event's writes are stored, and the process dies at the save of the stream's `lastN` and cursor;
 * - `after-save`: the process dies once that save is stored, before the next event;
 * - `write-fails`: the event's first write fails once, and the same server tries the event again, upstream's memory (the
 *   video playing) put back as it was before the attempt. It lands only on an event that writes: a line, or a game
 *   stopped, which ends the instance.
 *
 * The interruption is keyed on the event the server is handling, not on the
 * number a write runs under: a game started or stopped runs its writes under
 * the number of the event before it.
 *
 * Rows alone cannot show an event processed twice: the inserts ignore a row
 * already there. So the flows' calls are compared too, counting only what a
 * process did before it died. Killed before the save, or with a write failed,
 * the interrupted event runs again, and the calls beyond the reference run
 * must be exactly that event's first attempt, or for a game started or
 * stopped, which may find its session already open or closed, nothing at
 * all; killed after the save, there must be none. Nothing else repeats. Reference and subject share the same
 * stand-in for upstream's game-log flow, so this checks ingest's
 * orchestration around it, not upstream's flow itself.
 *
 * The prefixes, restart and kill points come from a seeded generator, so a
 * failure names the seed that reproduces it. Every run checks
 * `VRCX_PROPERTY_RUNS` (default 40) seeds from `VRCX_PROPERTY_SEED`, and 10
 * more drawn fresh from the clock, named in the test so a failure can be
 * rerun, and the seeds that once failed. A separate test checks that the
 * fixed seeds reach the cases this header names, every interruption point on a game started and on a game
 * stopped included (a failed write but on a start, which writes nothing).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';
import { trackStatement } from '../../src/db/scopes.ts';
import { createDeviceChannel, type DeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { batch, hello } from '../device/fixtures.ts';
import { fakeGameLog, fakeLocationStore, type Calls } from './fixtures.ts';

const RUNS = Math.max(1, Number(process.env.VRCX_PROPERTY_RUNS) || 40);
const FIRST_SEED = Number(process.env.VRCX_PROPERTY_SEED) || 194;
/** Seeds no earlier run has tried, so the property is checked beyond the fixed ones */
const FRESH = 10;
const FRESH_SEED = Date.now() % 0x7fffffff;

/**
 * Seeds that once failed, checked on every run. 1630673288: a player leaves, rejoins and leaves in one second, and the
 * server restarts cleanly before the game stops. Upstream's unique key keeps one "left" row of the two, so a rebuild
 * from the rows put the player back, and the stop wrote a "left" row the uninterrupted run does not.
 */
const REGRESSIONS = [1630673288];

const FILES = ['output_log_2026-12-10_09-00-00.txt', 'output_log_2026-12-10_09-40-00.txt'];

/** The size of a device's batches here: small, so a kill lands inside one. */
const BATCH = 7;

type Event = {
    [K in DeviceEventType['kind']]: Omit<Extract<DeviceEventType, { kind: K }>, 'n'>;
}[DeviceEventType['kind']];

/** A small, fast, seeded generator (mulberry32). */
function generator(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next, below: (n: number) => Math.floor(next() * n) };
}

/**
 * Two plays of about twenty lines each from an hour ago, one log file each, the first ended by `vrc-quit`: worlds,
 * players coming and going, events, lines in one second and lines repeated exactly. With `sessions`, the device
 * reports the game started before each play and stopped after the first.
 */
function recordedStream(random: ReturnType<typeof generator>, sessions: boolean): Event[] {
    const events: Event[] = [];
    let at = Date.now() - 60 * 60 * 1000;
    const present = new Set<number>();
    let world = 0;
    let file = FILES[0];
    const time = () => new Date(at).toJSON();
    const push = (...rest: string[]) => events.push({ kind: 'log', replay: false, item: [file, time(), ...rest] });
    const state = (gameRunning: boolean) =>
        events.push({ kind: 'state', at: time(), initial: false, gameRunning, steamVRRunning: false });
    const enter = () => {
        world++;
        present.clear();
        push('location', `wrld_00000000-0000-4000-8000-00000000000${world}:${world}`, `World ${world}`);
    };
    for (const [play, last] of [
        [0, false],
        [1, true]
    ] as const) {
        file = FILES[play];
        if (sessions) {
            state(true);
        }
        enter();
        for (let i = 0; i < 20; i++) {
            const previous = events.at(-1);
            if (previous?.kind === 'log' && random.below(6) === 0) {
                // The same line twice in its second: counted by its hash in the cursor.
                events.push({ ...previous, item: [...previous.item] });
                continue;
            }
            // Often in the same second as the line before.
            at += random.below(3) === 0 ? 0 : 1000 + random.below(20_000);
            const roll = random.below(10);
            const player = random.below(6);
            const name = `Player ${player}`;
            const id = `usr_00000000-0000-4000-a000-00000000000${player}`;
            if (roll === 0 && world < 4) {
                enter();
            } else if (roll < 5 && !present.has(player)) {
                present.add(player);
                push('player-joined', name, id);
            } else if (roll < 8) {
                present.delete(player);
                push('player-left', name, id);
            } else if (roll === 8) {
                // One URL per line: upstream's memory of the video playing does not survive a restart.
                push('video-play', `https://example.invalid/video/${play}.${i}`, name);
            } else {
                push('event', random.below(2) === 0 ? 'Same event' : `Event ${play}.${i}`);
            }
        }
        if (!last) {
            at += 2_000;
            push('vrc-quit');
            if (sessions) {
                at += 1_000;
                state(false);
            }
            at += 30_000;
        }
    }
    return events;
}

/** Where the interruption lands on its event: see the header. */
type KillPoint = 'mid-line' | 'before-save' | 'after-save' | 'write-fails';

const KILL_POINTS: readonly KillPoint[] = ['mid-line', 'before-save', 'after-save', 'write-fails'];

/**
 * The database as one server process opens it. Each process's statements go
 * through its own writer, and the next process opens the same file.
 */
async function openProcessDatabase(dir: string) {
    const handle: any = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker'
    });
    await migrate(handle);
    return handle;
}

/** A statement that failed, counted as one of the current event's, as the writer's own failure would be. */
function failedStatement(message: string): Promise<never> {
    const failure = Promise.reject(new Error(message));
    failure.catch(() => {});
    return trackStatement(failure);
}

/**
 * A server process over the database file: its channel and ingest, with upstream's in-memory state as a fresh one
 * has it. At `killAt` the process is interrupted at `killPoint`. A death closes its database at once, every statement
 * the process makes after it fails, and what it did after it is not counted.
 */
async function startServer(
    dir: string,
    { killAt = null, killPoint = 'after-save' }: { killAt?: number | null; killPoint?: KillPoint } = {}
) {
    const handle = await openProcessDatabase(dir);
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    /** How many calls and flows the server had made when the interrupted event started, and at the interruption */
    const marks = { calls: 0, flows: 0, callsAt: null as number | null, flowsAt: null as number | null };
    let died: Promise<void> | null = null;
    const killed = Promise.withResolvers<void>();
    const interrupted = () => {
        marks.callsAt ??= calls.length;
        marks.flowsAt ??= fake.game.flowCalls.length;
    };
    const kill = () => {
        interrupted();
        died ??= handle.close({ deadlineMs: 0 });
        killed.resolve();
        return failedStatement('The server process died');
    };
    let writeFailed = false;
    /** True while the server handles the interrupted event, its first time through */
    let handlingKilled = false;
    const sql = new Proxy(handle.sql, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') {
                return value;
            }
            return (...args: any[]) => {
                if (died !== null) {
                    return failedStatement('The server process died');
                }
                const [statement, params] = args as [unknown, Record<string, unknown> | null];
                const save = () => value.apply(target, args);
                // The first save that records the event as processed: its own, unless the record is saved late.
                const isSave =
                    killAt !== null &&
                    prop === 'ExecuteNonQuery' &&
                    typeof statement === 'string' &&
                    statement.startsWith('INSERT OR REPLACE INTO device (') &&
                    Number(params?.['@lastN']) >= killAt;
                if (isSave && (killPoint === 'before-save' || killPoint === 'mid-line')) {
                    return kill();
                }
                if (isSave && killPoint === 'after-save') {
                    return Promise.resolve(save()).then(kill);
                }
                return save();
            };
        }
    });
    const database = new Proxy(handle.database, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function' || !/^(add|update)/.test(String(prop))) {
                return value;
            }
            return (...args: unknown[]) => {
                if (died !== null) {
                    return failedStatement('The server process died');
                }
                if (handlingKilled && killPoint === 'mid-line') {
                    return kill();
                }
                if (handlingKilled && killPoint === 'write-fails' && !writeFailed) {
                    writeFailed = true;
                    interrupted();
                    return failedStatement('disk I/O error');
                }
                return value.apply(target, args);
            };
        }
    });
    const fake = fakeGameLog({ ...handle, database }, locationStore, calls);
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(() => sql, {
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql: () => sql,
                upstream: () => ({
                    ...fake,
                    locationStore,
                    gameLogDisabled: () => false,
                    handleGameLogNotification: () => {},
                    currentUserId: () => handle.dbVars.userId,
                    notificationsReady: () => true
                }),
                retryDelaysMs: [0, 0, 0, 0, 0]
            });
            return {
                ...ingest,
                async handle(device, event) {
                    // Once: the replay on a new stream numbers its events from 1 again.
                    handlingKilled = event.n === killAt && marks.callsAt === null;
                    if (handlingKilled) {
                        marks.calls = calls.length;
                        marks.flows = fake.game.flowCalls.length;
                    }
                    try {
                        return await ingest.handle(device, event);
                    } finally {
                        handlingKilled = false;
                    }
                }
            };
        }
    });
    // As `serve` starts: a session left open is restored, and its instance rebuilt from the stored rows.
    const restored = await ingest.restoreAtBoot(channel.registry);
    if (restored !== null) {
        await channel.inTurn(restored.id, () => ingest.rebuildSession(restored));
    }
    const upTo = <T>(list: T[], at: number | null) => (died === null || at === null ? list : list.slice(0, at));
    return {
        channel,
        handle,
        /** The calls the process made while it was alive */
        calls: () => upTo(calls, marks.callsAt),
        flows: () => upTo(fake.game.flowCalls, marks.flowsAt),
        /** Whether the interruption happened */
        interrupted: () => marks.callsAt !== null,
        /** What the interrupted event did before the interruption, or null if it was not interrupted */
        attempt: () =>
            marks.callsAt === null
                ? null
                : {
                      calls: calls.slice(marks.calls, marks.callsAt),
                      flows: fake.game.flowCalls.slice(marks.flows, marks.flowsAt)
                  },
        /** Resolves once the server has died */
        killed: killed.promise.then(() => died),
        get dead() {
            return died !== null;
        },
        stop: () => handle.close()
    };
}

const ROWS: Record<string, string> = {
    gamelog_location: 'created_at, location, world_name, time',
    gamelog_join_leave: 'created_at, type, display_name, location, user_id, time',
    gamelog_event: 'created_at, data',
    gamelog_video_play: 'created_at, video_url, location'
};

/** Every stored game-log row, without ids. */
async function storedRows(handle: any): Promise<Record<string, unknown[]>> {
    const result: Record<string, unknown[]> = {};
    for (const [table, columns] of Object.entries(ROWS)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- a few small reads, in order
        result[table] = await handle.sql.Execute(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`);
    }
    return result;
}

function numbered(events: Event[], replay: boolean | null = null): DeviceEventType[] {
    return events.map((event, i): DeviceEventType => {
        const n = i + 1;
        return event.kind === 'log' && replay !== null
            ? Object.assign({}, event, { replay, n })
            : Object.assign({}, event, { n });
    });
}

/** What each flow call was for: its type, line time and location. */
const callKey = (call: Calls[number]) => `${call.type} ${call.dt} ${call.location}`;

/** The items of `more` beyond those of `base`, which must hold every one of `base`'s by `key`. */
function extra<T>(base: T[], more: T[], key: (item: T) => string): T[] {
    const left = [...more];
    for (const item of base) {
        const index = left.findIndex((other) => key(other) === key(item));
        expect(index, `${key(item)} is missing`).toBeGreaterThanOrEqual(0);
        left.splice(index, 1);
    }
    return left;
}

/**
 * Which line a call was for. A repeated line can be called with another location than its first attempt: run again
 * after a restart, it finds the instance its first attempt stored. The rows show whether that changed anything.
 */
const lineKey = (call: Calls[number]) => `${call.type} ${call.dt}`;

const flowKey = (flow: { running: boolean; steamVR: boolean }) => `running ${flow.running}, SteamVR ${flow.steamVR}`;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each process's database closes before its files go
        await cleanup();
    }
});

/** A directory for one database file, removed after the test. */
function scratchDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-idempotent-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** Starts a server and closes its database after the test, unless it was killed. */
async function startProcess(dir: string, options: Parameters<typeof startServer>[1] = {}) {
    const server = await startServer(dir, options);
    cleanups.push(async () => {
        if (!server.dead) {
            await server.stop();
        }
    });
    return server;
}

/** Sends events in batches, as a device does, and expects each acknowledged. */
async function send(channel: DeviceChannel, device: { deviceId: string; stream: string }, events: DeviceEventType[]) {
    for (let i = 0; i < events.length; i += BATCH) {
        const part = events.slice(i, i + BATCH);
        // oxlint-disable-next-line eslint/no-await-in-loop -- a device sends one batch at a time
        const reply = await channel.events(batch(device, part[0].n, part));
        // Events the stream has processed already are acknowledged again, not processed.
        expect((reply.body as { acked: number }).acked).toBeGreaterThanOrEqual(part.at(-1).n);
    }
}

/** One case: the stream, the prefix sent, where the clean restart and the interruption land. */
function caseOf(seed: number) {
    const random = generator(seed);
    const sessions = random.below(2) === 0;
    const stream = recordedStream(random, sessions);
    const prefix = numbered(stream.slice(0, 1 + random.below(stream.length)));
    const restartAt = random.below(prefix.length + 1);
    // The interruption lands on any event after the clean restart.
    const after = prefix.filter((event) => event.n > restartAt);
    const killPoint = KILL_POINTS[random.below(KILL_POINTS.length)];
    // A failed write lands on a video line where it can: its retry reads upstream's memory of the video playing. Not on
    // a repeat of the video the interrupted process last saw, which upstream does not store, so writes nothing to fail.
    /** A video line's URL, or null for any other event */
    const videoUrl = (event: DeviceEventType) =>
        event.kind === 'log' && event.item[2] === 'video-play' ? event.item[3] : null;
    const videos = after.filter((event, i) => {
        const url = videoUrl(event);
        const previous = after.findLast((other, j) => j < i && videoUrl(other) !== null);
        return url !== null && (previous === undefined || videoUrl(previous) !== url);
    });
    // A game started or stopped is a few events among many: it is chosen on its own half of the time. A failed
    // write needs a write, which only a game stopped makes.
    const states = after.filter(
        (event) => event.kind === 'state' && (killPoint !== 'write-fails' || !event.gameRunning)
    );
    const candidates =
        states.length > 0 && random.below(2) === 0
            ? states
            : killPoint === 'write-fails' && videos.length > 0
              ? videos
              : after;
    const killed = candidates.length === 0 ? null : candidates[random.below(candidates.length)];
    return { sessions, prefix, restartAt, killPoint, killed };
}

function labelOf(seed: number, { sessions, prefix, restartAt, killPoint, killed }: ReturnType<typeof caseOf>) {
    const what = killed === null ? 'nothing' : killed.kind === 'log' ? killed.item[2] : `${killed.kind} event`;
    return `seed ${seed}, ${sessions ? 'sessions, ' : ''}${prefix.length} events, restart at ${restartAt}, ${killPoint} at ${killed?.n ?? null} (${what})`;
}

async function checkSeed(seed: number) {
    const theCase = caseOf(seed);
    const { prefix, restartAt, killPoint } = theCase;
    const killAt = theCase.killed?.n ?? null;
    const device = hello({ deviceId: '00000000-0000-4000-8000-0000000000d1' });
    const label = labelOf(seed, theCase);

    // Once.
    const onceDir = scratchDir();
    const reference = await startProcess(onceDir);
    await reference.channel.hello(device);
    await send(reference.channel, device, prefix);
    const expected = await storedRows(reference.handle);
    await reference.stop();

    // Twice: part of the prefix, a clean restart, the whole prefix again on the same stream (its numbers) with the
    // server interrupted inside it, a restart if it died, the whole prefix again, then its lines again as a replay on
    // a new stream.
    const twiceDir = scratchDir();
    const servers = [await startProcess(twiceDir)];
    await servers[0].channel.hello(device);
    await send(servers[0].channel, device, prefix.slice(0, restartAt));
    await servers[0].stop();
    const interrupted = await startProcess(twiceDir, { killAt, killPoint });
    servers.push(interrupted);
    expect(await interrupted.channel.hello(device)).toMatchObject({ status: 200, body: { lastN: restartAt } });
    if (killAt !== null && killPoint !== 'write-fails') {
        // An event that writes nothing gives a death at its first write no place to land: the prefix is then sent in
        // full, uninterrupted.
        const sent = send(interrupted.channel, device, prefix).catch((err) => {
            if (!interrupted.dead) {
                throw err;
            }
        });
        await Promise.race([interrupted.killed, sent]);
        if (interrupted.dead) {
            servers.push(await startProcess(twiceDir));
            await servers[2].channel.hello(device);
        }
    }
    const last = servers.at(-1);
    await send(last.channel, device, prefix);
    // The chosen event was interrupted, so the case checks what its label says. A failed write cannot land on a line
    // that writes nothing (a player leaving who never joined): only those may pass uninterrupted.
    const mayWriteNothing =
        killPoint === 'write-fails' && theCase.killed?.kind === 'log' && theCase.killed.item[2] !== 'video-play';
    expect(killAt === null || mayWriteNothing || interrupted.interrupted(), label).toBe(true);
    const replay = { ...device, stream: 'stream-replay' };
    await last.channel.hello(replay);
    await send(
        last.channel,
        replay,
        numbered(
            prefix.filter((event) => event.kind === 'log'),
            true
        )
    );

    expect(await storedRows(last.handle), label).toEqual(expected);
    // Interrupted before its save, a line runs again: its first attempt is all that repeats. A game started or
    // stopped may find its session already recorded as open or closed, and do nothing the second time. Interrupted
    // after its save, nothing repeats.
    const attempt = killPoint === 'after-save' ? null : interrupted.attempt();
    const calls = extra(
        reference.calls(),
        servers.flatMap((server) => server.calls()),
        callKey
    ).map(lineKey);
    const flows = extra(
        reference.flows(),
        servers.flatMap((server) => server.flows()),
        flowKey
    ).map(flowKey);
    const repeated = { calls: (attempt?.calls ?? []).map(lineKey), flows: (attempt?.flows ?? []).map(flowKey) };
    // Each repeat is one of the first attempt's, and a line repeats all of it.
    extra(calls, repeated.calls, String);
    extra(flows, repeated.flows, String);
    // A line repeats all of its first attempt; a game started or stopped all of it, or nothing.
    const none = theCase.killed?.kind === 'state' && calls.length === 0 && flows.length === 0;
    expect({ calls: calls.length, flows: flows.length }, label).toEqual(
        none ? { calls: 0, flows: 0 } : { calls: repeated.calls.length, flows: repeated.flows.length }
    );
}

describe('device ingest processes a resent prefix once', () => {
    const fixed = Array.from({ length: RUNS }, (_, i) => FIRST_SEED + i);
    const fresh = Array.from({ length: FRESH }, (_, i) => FRESH_SEED + i);

    it.each(fixed)('seed %i', checkSeed);

    it.each(fresh)('fresh seed %i', checkSeed);

    it.each(REGRESSIONS)('regression seed %i', checkSeed);

    // The fixed seeds are the cases every run is sure to check: this fails if a change to the generator leaves the
    // header's cases unreached by them.
    it('reaches every interruption point, on lines and state events, before and after a change of log file', () => {
        const reached = new Set<string>();
        for (const seed of fixed) {
            const { sessions, killPoint, killed } = caseOf(seed);
            if (killed === null) {
                continue;
            }
            reached.add(
                `${killPoint}, ${killed.kind === 'state' ? `game ${killed.gameRunning ? 'started' : 'stopped'}` : killed.kind}`
            );
            reached.add(`${killPoint}, ${sessions ? 'sessions' : 'no sessions'}`);
            if (killed.kind === 'log') {
                reached.add(`${killPoint}, file ${FILES.indexOf(killed.item[0])}`);
            }
        }
        const wanted = KILL_POINTS.flatMap((point) => [
            `${point}, log`,
            `${point}, game started`,
            `${point}, game stopped`,
            `${point}, sessions`,
            `${point}, no sessions`,
            `${point}, file 0`,
            `${point}, file 1`
        ])
            // A game start writes nothing a failed write could land on.
            .filter((item) => item !== 'write-fails, game started');
        expect(wanted.filter((item) => !reached.has(item))).toEqual([]);
    });
});
