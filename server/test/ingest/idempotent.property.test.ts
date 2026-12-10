/**
 * Whatever a device sends again, the server processes each line once. For a
 * stream of recorded-style events (world changes, joins and leaves, events,
 * identical lines in one second, `vrc-quit`, a new log file, the game
 * started and stopped), any prefix of it sent twice stores the same game-log
 * rows as the prefix sent once, and runs the same flows, with the server
 * restarting cleanly at one point and killed at another. A resend on the
 * same stream is skipped by the stream's last number, a resend as a replay on
 * a new stream by the cursor.
 *
 * Each server is a process of its own over the database file, and a kill
 * closes it without waiting, rolling back a transaction it left open. The
 * kill lands on a line either after its statements and before the save of the
 * stream's `lastN` and cursor, which are one transaction with them, or once
 * that transaction has committed; or, instead of a kill, that save fails once
 * and the same server rolls the line back and tries it again. Killed before
 * the commit, nothing of the line was stored and the next server runs it in
 * full. Killed after, the line is never run again. Rolled back, the retry
 * finds upstream's memory as it was before the line, so it stores the rows
 * the attempt lost (a video it took for the one already playing included).
 *
 * Rows alone cannot show a line processed twice: the inserts ignore a row
 * already there. So the flows' calls are compared too, counting only those of
 * a line's committed run: the calls of an attempt that did not commit are
 * dropped. That is what this test shows, and no more: a line's rows, its
 * place in the stream and its messages to clients commit once, but an effect
 * that leaves the process before the commit (an alert, a VRChat lookup it
 * started) happens again when the line is run again (docs/known-limitations.md).
 *
 * The prefixes and restart points come from a seeded generator, so a failure
 * names the seed that reproduces it. `VRCX_PROPERTY_RUNS` (default 20) and
 * `VRCX_PROPERTY_SEED` set how many run and where the seeds start.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';
import { createDeviceChannel, type DeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { batch, hello } from '../device/fixtures.ts';
import { fakeGameLog, fakeLocationStore, type Calls } from './fixtures.ts';

const RUNS = Math.max(1, Number(process.env.VRCX_PROPERTY_RUNS) || 20);
const FIRST_SEED = Number(process.env.VRCX_PROPERTY_SEED) || 0x1d3;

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

/** Where a kill lands on its line: inside the line's transaction, before the commit, or once it has committed. */
type KillPoint = 'before-commit' | 'after-commit' | 'rollback';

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

/**
 * `sql` with the save of a device record numbered `killAt` never sent: the
 * process dies there. In a line's transaction, that is after its statements
 * and before its commit. The save fails once the database has closed, so the
 * dead process lets go of the turn every device's lines share in this one.
 * `kill` returns null for a save that fails without a death, once.
 */
function killingSave(sql: any, killAt: number, kill: () => Promise<void> | null) {
    let failed = false;
    return new Proxy(sql, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== 'ExecuteNonQuery') {
                return typeof value === 'function' ? value.bind(target) : value;
            }
            return (statement: string, args: Record<string, unknown> | null) => {
                if (statement.startsWith('INSERT OR REPLACE INTO device (') && args?.['@lastN'] === killAt && !failed) {
                    const died = kill();
                    if (died === null) {
                        failed = true;
                        return Promise.reject(new Error('disk I/O error'));
                    }
                    return died.then(() => {
                        throw new Error('The server process died');
                    });
                }
                return value.call(target, statement, args);
            };
        }
    });
}

/**
 * A server process over the database file: its channel and ingest, with upstream's in-memory state as a fresh one
 * has it. `kill` stops it at `killAt`, then closes its database at once, as the process's death would.
 */
async function startServer(
    dir: string,
    { killAt = null, killPoint = 'after-commit' }: { killAt?: number | null; killPoint?: KillPoint } = {}
) {
    const handle = await openProcessDatabase(dir);
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    const fake = fakeGameLog(handle, locationStore, calls);
    /** How many calls the server had made when the killed line started */
    let callsBefore = 0;
    let died: Promise<void> | null = null;
    /** Closes the database at once, as the process's death would: an open transaction is rolled back. */
    const kill = () => {
        if (killPoint === 'rollback') {
            // Rolled back: the attempt's calls are not the line's, which runs again at once.
            calls.length = callsBefore;
            return null;
        }
        if (died === null) {
            if (killPoint === 'before-commit') {
                // Uncommitted: nothing the line did outlives the process.
                calls.length = callsBefore;
            }
            died = handle.close({ deadlineMs: 0 });
            killed.resolve();
        }
        return died;
    };
    const killed = Promise.withResolvers<void>();
    const sql = killAt !== null && killPoint !== 'after-commit' ? killingSave(handle.sql, killAt, kill) : handle.sql;
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(() => sql, {
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql: () => sql,
                upstream: () => ({ ...fake, locationStore }),
                retryDelaysMs: [0, 0, 0, 0, 0]
            });
            return {
                ...ingest,
                async handle(device, event) {
                    if (event.n === killAt) {
                        callsBefore = calls.length;
                    }
                    const result = await ingest.handle(device, event);
                    if (event.n === killAt && killPoint === 'after-commit') {
                        // Killed once the line's transaction has committed, before the stream's queue goes on.
                        await kill();
                        await new Promise(() => {});
                    }
                    return result;
                }
            };
        }
    });
    // As `serve` starts: a session left open is restored, and its instance rebuilt from the stored rows.
    const restored = await ingest.restoreAtBoot(channel.registry);
    if (restored !== null) {
        await channel.inTurn(restored.id, () => ingest.rebuildSession(restored));
    }
    return {
        channel,
        handle,
        calls,
        flows: fake.game.flowCalls,
        /** Resolves once the server has died, its open transaction rolled back */
        killed: killed.promise.then(() => died),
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

/** The calls in `more` beyond those in `base`, which must hold every one of `base`'s. */
function extraCalls(base: Calls, more: Calls): string[] {
    const left = new Map<string, number>();
    for (const call of more) {
        left.set(callKey(call), (left.get(callKey(call)) ?? 0) + 1);
    }
    for (const call of base) {
        const count = left.get(callKey(call)) ?? 0;
        expect(count, `the call ${callKey(call)} is missing`).toBeGreaterThan(0);
        left.set(callKey(call), count - 1);
    }
    return [...left].flatMap(([key, count]) => Array.from({ length: count }, () => key));
}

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
    let dead = false;
    void server.killed.then(() => {
        dead = true;
    });
    cleanups.push(async () => {
        if (!dead) {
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

describe('device ingest processes a resent prefix once', () => {
    const seeds = Array.from({ length: RUNS }, (_, i) => FIRST_SEED + i);

    it.each(seeds)('seed %i', async (seed) => {
        const random = generator(seed);
        const sessions = random.below(2) === 0;
        const stream = recordedStream(random, sessions);
        const prefix = numbered(stream.slice(0, 1 + random.below(stream.length)));
        const restartAt = random.below(prefix.length + 1);
        // The kill lands on a line after the clean restart, inside a batch where it can.
        const lines = prefix.filter((event) => event.kind === 'log' && event.n > restartAt);
        const killPoint: KillPoint = (['before-commit', 'after-commit', 'rollback'] as const)[random.below(3)];
        // A rollback lands on a video line where it can: its retry reads upstream's memory of the video playing.
        const videos = lines.filter((event) => event.kind === 'log' && event.item[2] === 'video-play');
        const candidates = killPoint === 'rollback' && videos.length > 0 ? videos : lines;
        const killAt = candidates.length === 0 ? null : candidates[random.below(candidates.length)].n;
        const device = hello({ deviceId: '00000000-0000-4000-8000-0000000000d1' });
        const label = `seed ${seed}, ${sessions ? 'sessions, ' : ''}${prefix.length} events, restart at ${restartAt}, kill ${killPoint} at ${killAt}`;

        // Once.
        const onceDir = scratchDir();
        const reference = await startProcess(onceDir);
        await reference.channel.hello(device);
        await send(reference.channel, device, prefix);
        const expected = await storedRows(reference.handle);
        await reference.stop();

        // Twice: part of the prefix, a clean restart, the whole prefix again on the same stream (its numbers) with the
        // server killed inside it, a restart, the whole prefix again, then its lines again as a replay on a new stream.
        const twiceDir = scratchDir();
        const servers = [await startProcess(twiceDir)];
        await servers[0].channel.hello(device);
        await send(servers[0].channel, device, prefix.slice(0, restartAt));
        await servers[0].stop();
        servers.push(await startProcess(twiceDir, { killAt, killPoint }));
        expect(await servers[1].channel.hello(device)).toMatchObject({ status: 200, body: { lastN: restartAt } });
        if (killAt !== null && killPoint !== 'rollback') {
            void send(servers[1].channel, device, prefix).catch(() => {});
            await servers[1].killed;
            servers.push(await startProcess(twiceDir));
            await servers[2].channel.hello(device);
        }
        const last = servers.at(-1);
        await send(last.channel, device, prefix);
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
        const extra = extraCalls(
            reference.calls,
            servers.flatMap((server) => server.calls)
        );
        // No line's committed run happened twice, the one the kill interrupted included.
        expect(extra, label).toEqual([]);
        expect(
            servers.flatMap((server) => server.flows),
            label
        ).toEqual(reference.flows);
    });
});
