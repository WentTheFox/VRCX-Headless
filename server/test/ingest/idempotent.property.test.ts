/**
 * Whatever a device sends again, the server stores each line's rows once.
 * For a stream of recorded-style lines (world changes, joins and leaves,
 * events, identical lines in one second), any prefix of it sent twice, with
 * the server restarting at any point, stores the same game-log rows as the
 * prefix sent once: a resend on the same stream is skipped by the stream's
 * last number, a resend as a replay on a new stream by the cursor.
 *
 * The prefixes and restart points come from a seeded generator, so a failure
 * names the seed that reproduces it. `VRCX_PROPERTY_RUNS` (default 20) and
 * `VRCX_PROPERTY_SEED` set how many run and where the seeds start.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { createDeviceChannel, type DeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest } from '../../src/ingest/device-ingest.ts';
import { batch, hello } from '../device/fixtures.ts';
import { fakeGameLog, fakeLocationStore, workerDatabase, type Calls } from './fixtures.ts';

const RUNS = Math.max(1, Number(process.env.VRCX_PROPERTY_RUNS) || 20);
const FIRST_SEED = Number(process.env.VRCX_PROPERTY_SEED) || 0x1d3;

const FILE = 'output_log_2026-12-10_09-00-00.txt';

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

/** A play of about forty lines from an hour ago: worlds, players coming and going, events, repeats in one second. */
function recordedStream(random: ReturnType<typeof generator>): string[][] {
    const lines: string[][] = [];
    let at = Date.now() - 60 * 60 * 1000;
    const present = new Set<number>();
    let world = 0;
    const time = () => new Date(at).toJSON();
    const push = (...rest: string[]) => lines.push([FILE, time(), ...rest]);
    const enter = () => {
        world++;
        present.clear();
        push('location', `wrld_00000000-0000-4000-8000-00000000000${world}:${world}`, `World ${world}`);
    };
    enter();
    for (let i = 0; i < 40; i++) {
        // Often in the same second as the line before.
        at += random.below(3) === 0 ? 0 : 1000 + random.below(20_000);
        const roll = random.below(10);
        const player = random.below(6);
        const name = `Player ${player}`;
        const id = `usr_00000000-0000-4000-a000-00000000000${player}`;
        if (roll === 0 && world < 3) {
            enter();
        } else if (roll < 5 && !present.has(player)) {
            present.add(player);
            push('player-joined', name, id);
        } else if (roll < 8) {
            present.delete(player);
            push('player-left', name, id);
        } else {
            push('event', random.below(2) === 0 ? 'Same event' : `Event ${i}`);
        }
    }
    return lines;
}

/** A server over the database: its channel and ingest, with upstream's in-memory state as a fresh process has it. */
function startServer(handle: any): DeviceChannel {
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    const fake = fakeGameLog(handle, locationStore, calls);
    return createDeviceChannel(() => handle.sql, {
        sink: (sessions) =>
            createDeviceIngest({
                sessions,
                sql: () => handle.sql,
                upstream: () => ({ ...fake, locationStore }),
                retryDelaysMs: [0, 0, 0, 0, 0]
            })
    });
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

function logEvents(lines: string[][], replay: boolean, firstN = 1): DeviceEventType[] {
    return lines.map((item, i) => ({ kind: 'log', n: firstN + i, replay, item }));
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

/** Sends events in batches of at most `size`, as a device does, and expects each acknowledged. */
async function send(channel: DeviceChannel, device: { deviceId: string; stream: string }, events: DeviceEventType[]) {
    for (let i = 0; i < events.length; i += 7) {
        const part = events.slice(i, i + 7);
        // oxlint-disable-next-line eslint/no-await-in-loop -- a device sends one batch at a time
        const reply = await channel.events(batch(device, part[0].n, part));
        // Events the stream has processed already are acknowledged again, not processed.
        expect((reply.body as { acked: number }).acked).toBeGreaterThanOrEqual(part.at(-1).n);
    }
}

describe('device ingest stores a resent prefix once', () => {
    const seeds = Array.from({ length: RUNS }, (_, i) => FIRST_SEED + i);

    it.each(seeds)('seed %i', async (seed) => {
        const random = generator(seed);
        const stream = recordedStream(random);
        const prefix = stream.slice(0, 1 + random.below(stream.length));
        const restartAt = random.below(prefix.length + 1);
        const device = hello({ deviceId: '00000000-0000-4000-8000-0000000000d1' });

        // Once.
        const once = await scratch();
        const reference = startServer(once.handle);
        await reference.hello(device);
        await send(reference, device, logEvents(prefix, false));
        const expected = await storedRows(once.handle);

        // Twice, with a restart: part of the prefix, the restart, the whole prefix again on the same stream (its
        // numbers), then the whole prefix again as a replay on a new stream.
        const twice = await scratch();
        let server = startServer(twice.handle);
        await server.hello(device);
        await send(server, device, logEvents(prefix.slice(0, restartAt), false));
        server = startServer(twice.handle);
        const again = await server.hello(device);
        expect(again).toMatchObject({ status: 200, body: { lastN: restartAt } });
        await send(server, device, logEvents(prefix, false));
        const replay = { ...device, stream: 'stream-replay' };
        await server.hello(replay);
        await send(server, replay, logEvents(prefix, true));

        expect(await storedRows(twice.handle), `seed ${seed}, ${prefix.length} lines, restart at ${restartAt}`).toEqual(
            expected
        );
    });
});
