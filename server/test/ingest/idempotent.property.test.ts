/**
 * Whatever a device sends again, the server processes each line once. For a
 * stream of recorded-style events (world changes, joins and leaves, events,
 * identical lines in one second, `vrc-quit`, a new log file, the game
 * started and stopped), any prefix of it sent twice stores the same game-log
 * rows as the prefix sent once, and runs the same flows, with the server
 * restarting cleanly at one point and killed at another, between a line's
 * statements and the save of the stream's `lastN` and cursor. A resend on the
 * same stream is skipped by the stream's last number, a resend as a replay on
 * a new stream by the cursor. Only the line the kill interrupted may run a
 * second time; its rows are kept once by the tables' unique keys.
 *
 * Rows alone cannot show a line processed twice: the inserts ignore a row
 * already there. So the flows' calls are compared too.
 *
 * The prefixes and restart points come from a seeded generator, so a failure
 * names the seed that reproduces it. `VRCX_PROPERTY_RUNS` (default 20) and
 * `VRCX_PROPERTY_SEED` set how many run and where the seeds start.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { createDeviceChannel, type DeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { batch, hello } from '../device/fixtures.ts';
import { fakeGameLog, fakeLocationStore, workerDatabase, type Calls } from './fixtures.ts';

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

/** A server process over the database: its channel and ingest, with upstream's in-memory state as a fresh one has it. */
async function startServer(handle: any, { killAt = null }: { killAt?: number | null } = {}) {
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    const fake = fakeGameLog(handle, locationStore, calls);
    const killed = Promise.withResolvers<void>();
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(() => handle.sql, {
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql: () => handle.sql,
                upstream: () => ({ ...fake, locationStore }),
                retryDelaysMs: [0, 0, 0, 0, 0]
            });
            return {
                ...ingest,
                async handle(device, event) {
                    const result = await ingest.handle(device, event);
                    if (event.n === killAt) {
                        // Killed: the line's statements are stored, the stream's record is not saved.
                        killed.resolve();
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
    return { channel, calls, flows: fake.game.flowCalls, killed: killed.promise };
}

const ROWS: Record<string, string> = {
    gamelog_location: 'created_at, location, world_name, time',
    gamelog_join_leave: 'created_at, type, display_name, location, user_id, time',
    gamelog_event: 'created_at, data'
};

/** Every stored game-log row, without ids. */
async function storedRows(handle: any): Promise<Record<string, unknown[]>> {
    const result: Record<string, unknown[]> = {};
    for (const [table, columns] of Object.entries(ROWS)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- three small reads, in order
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

type Db = Awaited<ReturnType<typeof workerDatabase>>;

const open: Db[] = [];

afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
});

async function scratch(): Promise<Db> {
    const db = await workerDatabase();
    open.push(db);
    return db;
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
        const killAt = lines.length === 0 ? null : lines[random.below(lines.length)].n;
        const device = hello({ deviceId: '00000000-0000-4000-8000-0000000000d1' });
        const label = `seed ${seed}, ${sessions ? 'sessions, ' : ''}${prefix.length} events, restart at ${restartAt}, kill at ${killAt}`;

        // Once.
        const once = await scratch();
        const reference = await startServer(once.handle);
        await reference.channel.hello(device);
        await send(reference.channel, device, prefix);
        const expected = await storedRows(once.handle);

        // Twice: part of the prefix, a clean restart, the whole prefix again on the same stream (its numbers) with the
        // server killed inside it, a restart, the whole prefix again, then its lines again as a replay on a new stream.
        const twice = await scratch();
        const servers = [await startServer(twice.handle)];
        await servers[0].channel.hello(device);
        await send(servers[0].channel, device, prefix.slice(0, restartAt));
        servers.push(await startServer(twice.handle, { killAt }));
        expect(await servers[1].channel.hello(device)).toMatchObject({ status: 200, body: { lastN: restartAt } });
        if (killAt !== null) {
            void send(servers[1].channel, device, prefix).catch(() => {});
            await servers[1].killed;
            servers.push(await startServer(twice.handle));
            await servers[2].channel.hello(device);
        }
        await send(servers.at(-1).channel, device, prefix);
        const replay = { ...device, stream: 'stream-replay' };
        await servers.at(-1).channel.hello(replay);
        await send(
            servers.at(-1).channel,
            replay,
            numbered(
                prefix.filter((event) => event.kind === 'log'),
                true
            )
        );

        expect(await storedRows(twice.handle), label).toEqual(expected);
        const extra = extraCalls(
            reference.calls,
            servers.flatMap((server) => server.calls)
        );
        const killed = prefix.find((event) => event.n === killAt);
        const rerun = killed?.kind === 'log' ? `${killed.item[2]} ${killed.item[1]} ` : null;
        // Only the line the kill interrupted ran again, if it reached the flow at all.
        expect(extra.length, `${label}: ${extra.join('; ')}`).toBeLessThanOrEqual(1);
        expect(
            extra.every((key) => rerun !== null && key.startsWith(rerun)),
            `${label}: ${extra.join('; ')}`
        ).toBe(true);
        expect(
            servers.flatMap((server) => server.flows),
            label
        ).toEqual(reference.flows);
    });
});
