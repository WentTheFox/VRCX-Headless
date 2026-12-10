/**
 * The desktop's half of the device channel against the server's half: the
 * real device reader, sender and outbox, over the in-memory outbox files and
 * the fake `LogWatcher`, talking to the real device channel with device
 * ingest over a scratch database (`ingestWorld`). Every other desktop test
 * talks to a model of the server, and every server test to a model of the
 * desktop; this one would catch the two models disagreeing with each other.
 *
 * The server's game-log flow is the ingest tests' stand-in, whose rows for
 * the line types sent here match upstream's (`expectedRows`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadIdentity } from '../../../client-desktop/device/identity.ts';
import { openOutbox, type OutboxFiles } from '../../../client-desktop/device/outbox.ts';
import { createDeviceReader } from '../../../client-desktop/device/reader.ts';
import { createDeviceSender, type DeviceReply, type DeviceSender } from '../../../client-desktop/device/sender.ts';
import type { DeviceLine } from '../harness/device-types.ts';
import { expectedRows, TABLE_OF } from '../harness/expected-rows.ts';
import { createFakeLogWatcher } from '../harness/fake-logwatcher.ts';
import { ingestWorld } from '../ingest/fixtures.ts';
import { DEVICE, guardPassRace, memoryFiles, memoryStorage } from './doubles.ts';

const FILE = 'output_log_real_channel.txt';
/** Whole seconds, as the cursor counts them. */
const START = Math.floor((Date.now() - 10 * 60_000) / 1000) * 1000;
const at = (second: number) => new Date(START + second * 1000).toISOString();
const joined = (second: number, n: number): DeviceLine => [FILE, at(second), 'player-joined', `P${n}`, `usr_p${n}`];
const left = (second: number, n: number): DeviceLine => [FILE, at(second), 'player-left', `P${n}`, `usr_p${n}`];
const location = (second: number, world: string): DeviceLine => [FILE, at(second), 'location', `${world}:1`, world];
const event = (second: number, text: string): DeviceLine => [FILE, at(second), 'event', text];

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;
let senders: DeviceSender[] = [];

afterEach(async () => {
    await Promise.all(senders.map((sender) => sender.stop()));
    senders = [];
    await world?.close();
    world = null;
});

/** The rows stored in each game-log table. */
async function storedRows(): Promise<Record<string, number>> {
    const tables = [...new Set(Object.values(TABLE_OF))];
    const counts: Record<string, number> = {};
    for (const table of tables) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- a handful of tables
        counts[table] = await world.rows(table);
    }
    return counts;
}

describe('the desktop against the real device channel', () => {
    // Passing proves the desktop's reader, sender and outbox and the server's channel and ingest agree: through a
    // dropped reply, a restart of the desktop's sender and a `restart` from the server, every line is stored once.
    it('stores a session’s lines once each, through a dropped reply, a desktop restart and a forced restart', async () => {
        world = await ingestWorld();
        const storage = memoryStorage();
        const files: OutboxFiles = memoryFiles();
        const game = { running: true };
        const control = { dropReply: false, restartNext: false };
        /** Each event sent, as `stream:n`, every time it is sent. */
        const sent: string[] = [];
        const transport = {
            async hello(body): Promise<DeviceReply> {
                const reply = await world.channel.hello({ ...body, name: 'Desk', platform: 'windows' });
                return { httpStatus: reply.status, body: reply.body };
            },
            async events(body): Promise<DeviceReply> {
                if (control.restartNext) {
                    control.restartNext = false;
                    return { httpStatus: 200, body: { restart: true } };
                }
                sent.push(...body.events.map((sentEvent) => `${body.stream}:${sentEvent.n}`));
                const reply = await world.channel.events(body);
                if (control.dropReply) {
                    control.dropReply = false;
                    return { transportError: 'timeout', error: 'the reply was lost' };
                }
                return { httpStatus: reply.status, body: reply.body };
            }
        };
        const written: DeviceLine[] = [];

        /** A desktop start: a native LogWatcher holding the log so far, and a reader and sender over the same files. */
        async function startDesktop() {
            const native = createFakeLogWatcher({ items: [...written] });
            const outbox = await openOutbox(files);
            const identity = await loadIdentity(storage, outbox.key);
            const reader = createDeviceReader({
                native,
                game: { IsGameRunning: async () => game.running, IsSteamVRRunning: async () => false },
                outbox,
                storage,
                now: () => new Date(),
                sleep: guardPassRace(native)
            });
            const sender = createDeviceSender({
                transport,
                outbox,
                identity,
                gameState: reader.gameState,
                replay: reader.replayFromCursor,
                afterHello: reader.afterHello,
                onHello: reader.onHello,
                onHelloFailed: reader.onHelloFailed
            });
            senders.push(sender);
            reader.attach(sender);
            await reader.prepare();
            sender.start();
            await reader.started();
            return { native, reader, sender };
        }

        /** VRChat writes the lines; the reader's next tick forwards them, and the server stores them. */
        async function play(desktop: Awaited<ReturnType<typeof startDesktop>>, lines: DeviceLine[]) {
            written.push(...lines);
            desktop.native.write(lines);
            desktop.native.pass();
            await desktop.reader.tick();
            await vi.waitFor(async () => expect(await storedRows()).toEqual(expectedRows(written)), {
                timeout: 20_000,
                interval: 50
            });
        }

        const device = () => world.channel.registry.get(DEVICE);
        let desktop = await startDesktop();
        // The initial event opened the session: the server's game is the desktop's.
        await vi.waitFor(() => expect(device()?.sessionOpen).toBe(true), { timeout: 10_000 });

        await play(desktop, [location(0, 'wrld_a'), joined(1, 1), joined(2, 2), event(3, 'first')]);

        control.dropReply = true;
        await play(desktop, [left(4, 1), joined(5, 3)]);

        await desktop.sender.stop();
        desktop = await startDesktop();
        await play(desktop, [event(6, 'after the restart'), left(7, 2), event(7, 'in the cursor’s second')]);

        // The new stream replays from the cursor's second: its lines the server has must not be stored again.
        const streamBefore = device().stream;
        control.restartNext = true;
        await play(desktop, [location(8, 'wrld_b'), joined(9, 4)]);
        expect(device().stream).not.toBe(streamBefore);

        // Nothing arrives late: the stored rows still match, and the device's cursor is the last line's second.
        await desktop.reader.tick();
        expect(await storedRows()).toEqual(expectedRows(written));
        // After the lost reply the desktop learnt from its next hello what was stored, and offered nothing again.
        expect(sent.filter((key, i) => sent.indexOf(key) !== i)).toEqual([]);
        // The game-log flow ran each line once: unique keys would hide a second run from the row counts.
        expect(world.calls.map((call) => [call.type, call.dt])).toEqual(written.map((line) => [line[2], line[1]]));
        expect(device().cursorSecond).toBe(at(9));
        expect(device().sessionOpen).toBe(true);
    }, 60_000);
});
