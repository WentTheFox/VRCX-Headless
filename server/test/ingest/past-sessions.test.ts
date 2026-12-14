/**
 * Past plays in a replay: each log file is one play, which ends at its last
 * line when the next file starts, at a replayed `vrc-quit`, or at the last
 * line when the `initial` event finds the game stopped. Players still there
 * get "left" rows stamped with the closing line's time; without a location
 * the end clears the context without writing.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { stateEvent } from '../device/fixtures.ts';
import { FILE, ingestWorld, line, lineIn, replayed } from './fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const T3 = '2026-12-10T10:00:03.000Z';
const T9 = '2026-12-10T10:00:09.000Z';
const NEXT_FILE = 'output_log_2026-12-10_11-00-00.txt';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const state = (gameRunning: boolean, at: string, initial = false) => {
    const { n: _n, ...event } = { ...stateEvent(0, gameRunning, at), initial };
    return event;
};

async function leftRows() {
    return world.handle.sql.Execute(
        "SELECT created_at, display_name, location, time FROM gamelog_join_leave WHERE type = 'OnPlayerLeft' ORDER BY id"
    );
}

async function locationTimes() {
    return world.handle.sql.Execute('SELECT created_at, time FROM gamelog_location ORDER BY id');
}

const device = () => world.channel.registry.get(world.device.deviceId);

describe('past sessions in a replay', () => {
    it('closes the first of two files at its last line', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            replayed(T2, 'event', 'the last line of the first play'),
            lineIn(NEXT_FILE, T9, 'event', 'the next launch')
        ]);
        expect(await leftRows()).toEqual([[T2, 'Player 1', 'wrld_a:1', 1000]]);
        expect(await locationTimes()).toEqual([[T, 2000]]);
        expect(device().replayContext).toMatchObject({ location: '', players: [], file: NEXT_FILE });
    });

    it('closes a running session when its replayed lines move to a new file', async () => {
        world = await ingestWorld();
        await world.send([state(true, T), replayed(T1, 'location', 'wrld_a:1', 'World A')]);
        expect(device().sessionOpen).toBe(true);
        await world.send([lineIn(NEXT_FILE, T9, 'event', 'the next launch')]);
        expect(device().sessionOpen).toBe(false);
    });

    it('closes at a replayed vrc-quit, stamped with its time', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            replayed(T3, 'vrc-quit')
        ]);
        expect(await leftRows()).toEqual([[T3, 'Player 1', 'wrld_a:1', 2000]]);
        expect(device().replayContext).toMatchObject({ location: '', players: [] });
    });

    it('ends an instance at a replayed world change, stamped with that line', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            replayed(T3, 'location', 'wrld_b:1', 'World B')
        ]);
        expect(await leftRows()).toEqual([[T3, 'Player 1', 'wrld_a:1', 2000]]);
        expect(device().replayContext).toMatchObject({ location: 'wrld_b:1', players: [] });
    });

    it('closes at the last line when the initial event finds the game stopped', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            replayed(T2, 'event', 'the last line'),
            state(false, T9, true)
        ]);
        expect(await leftRows()).toEqual([[T2, 'Player 1', 'wrld_a:1', 1000]]);
    });

    it('closes at the device’s time when it reports the game stopped', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            state(false, T9)
        ]);
        expect(await leftRows()).toEqual([[T9, 'Player 1', 'wrld_a:1', 8000]]);
    });

    it('clears without writing when the replay has no location', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            replayed(T2, 'location', 'wrld_a:1', 'World A'),
            lineIn(NEXT_FILE, T9, 'player-joined', 'Player 2', 'usr_2'),
            state(false, T9, true)
        ]);
        // The first player joined before any location: the world change clears them without a row.
        expect(await leftRows()).toEqual([]);
        expect(device().replayContext).toMatchObject({ location: '', players: [], file: NEXT_FILE });
    });

    it('keeps the server’s own game state and shared location while it closes plays', async () => {
        world = await ingestWorld();
        const shared = world.locationStore.lastLocation;
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            lineIn(NEXT_FILE, T9, 'event', 'the next launch')
        ]);
        expect(world.locationStore.lastLocation).toBe(shared);
        expect(world.calls.map((call) => call.location)).toEqual(['wrld_a:1', 'wrld_a:1', '']);
    });

    it('ends nothing with the game log disabled, as upstream changes nothing then', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        world.settings.gameLogDisabled = true;
        await world.send([replayed(T3, 'location', 'wrld_b:1', 'World B')]);
        expect(await leftRows()).toEqual([]);
        expect(device().replayContext).toMatchObject({ location: 'wrld_a:1', lastLineAt: T1 });
    });

    it('keeps the context as it was while the game log is disabled, and ends its play at its own last line', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        world.settings.gameLogDisabled = true;
        await world.send([lineIn(NEXT_FILE, T3, 'event', 'skipped'), lineIn(NEXT_FILE, T9, 'event', 'skipped')]);
        expect(device().replayContext).toMatchObject({ location: 'wrld_a:1', file: FILE, lastLineAt: T1 });
        world.settings.gameLogDisabled = false;
        await world.send([lineIn(NEXT_FILE, '2026-12-10T10:00:10.000Z', 'event', 'read again')]);
        expect(await leftRows()).toEqual([[T1, 'Player 1', 'wrld_a:1', 0]]);
    });

    it('ends nothing at a stop, and keeps the session, while the game log is disabled', async () => {
        world = await ingestWorld();
        await world.send([state(true, T), replayed(T, 'location', 'wrld_a:1', 'World A')]);
        await world.send([replayed(T1, 'player-joined', 'Player 1', 'usr_1')]);
        world.settings.gameLogDisabled = true;
        await world.send([lineIn(NEXT_FILE, T3, 'event', 'skipped')]);
        expect(device().sessionOpen).toBe(true);
        await world.send([state(false, T9)]);
        expect(await leftRows()).toEqual([]);
        expect(device().replayContext).toMatchObject({ location: 'wrld_a:1', players: [{ userId: 'usr_1' }] });
    });
});
