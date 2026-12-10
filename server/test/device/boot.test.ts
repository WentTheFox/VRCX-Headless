/**
 * A session left open across a server restart: the stored flag makes the
 * game running again before the server signs in, without the flow, so the
 * API path's early return holds during start-up; the session is detached
 * until its device says hello; device requests wait for the instance's
 * rebuild; and a flag another server version stored is ignored.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createDeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { ingestWorld } from '../ingest/fixtures.ts';
import { hello, signedInServer, stateEvent } from './fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const state = (gameRunning: boolean, at: string) => {
    const { n: _n, ...event } = stateEvent(0, gameRunning, at);
    return event;
};

/** The channel a restarted server builds over the same database, with the same upstream. */
function restarted(sessionMinor: string | null = null) {
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(() => world.handle.sql, {
        sessionMinor,
        sink: (sessions) => {
            ingest = createDeviceIngest({ sessions, sql: () => world.handle.sql, upstream: world.upstream });
            return ingest;
        }
    });
    return { channel, ingest };
}

/** The server process restarting: upstream's stores start again with the game not running. */
function newProcess() {
    world.game.gameStore.setIsGameRunning(false);
    world.game.flowCalls.length = 0;
}

describe('a session left open across a restart', () => {
    it('sets the game-running flag before sign-in, without the flow, and is detached', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        newProcess();
        const { channel, ingest } = restarted();
        const device = await ingest.restoreAtBoot(channel.registry);
        expect(device?.id).toBe(world.device.deviceId);
        expect(world.game.gameStore.isGameRunning).toBe(true);
        expect(world.game.flowCalls).toEqual([]);
        expect(channel.sessions.stateOf(device)).toBe('detached');
        // Its device's hello re-attaches it; the initial event that follows changes nothing.
        await channel.hello({ ...world.device, gameRunning: true });
        expect(channel.sessions.stateOf(device)).toBe('running');
    });

    it('ignores a flag another server version stored', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        newProcess();
        const { channel, ingest } = restarted('20261210.9');
        expect(await ingest.restoreAtBoot(channel.registry)).toBeNull();
        expect(world.game.gameStore.isGameRunning).toBe(false);
    });

    it('restores nothing when no session was open', async () => {
        world = await ingestWorld();
        await world.send([state(true, T), state(false, T1)]);
        newProcess();
        const { channel, ingest } = restarted();
        expect(await ingest.restoreAtBoot(channel.registry)).toBeNull();
        expect(world.game.gameStore.isGameRunning).toBe(false);
    });

    it('rebuilds the instance from the stored rows', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            { kind: 'log' as const, replay: false, item: ['output_log.txt', T, 'location', 'wrld_a:1', 'World A'] },
            { kind: 'log' as const, replay: false, item: ['output_log.txt', T1, 'player-joined', 'Player 1', 'usr_1'] }
        ]);
        newProcess();
        world.locationStore.setLastLocation({
            date: null,
            location: '',
            name: '',
            playerList: new Map(),
            friendList: new Map()
        });
        const { channel, ingest } = restarted();
        const device = await ingest.restoreAtBoot(channel.registry);
        await channel.inTurn(device.id, () => ingest.rebuildSession(device));
        expect(world.locationStore.lastLocation.location).toBe('wrld_a:1');
        expect([...world.locationStore.lastLocation.playerList.keys()]).toEqual(['usr_1']);
        expect(world.game.loadedCount).toBe(1);
    });
});

describe('device requests during start-up', () => {
    it('are refused with a retry until the rebuild has finished', async () => {
        world = await ingestWorld();
        let finish: () => void;
        const rebuilt = new Promise<void>((resolve) => {
            finish = resolve;
        });
        world.channel.holdUntil(rebuilt);
        const server = await signedInServer({ deviceChannel: world.channel });
        try {
            const held = await server.post('/api/device/hello', hello());
            expect(held.status).toBe(503);
            expect(held.headers.get('retry-after')).toBe('5');
            finish();
            await rebuilt;
            expect((await server.post('/api/device/hello', hello())).status).toBe(200);
        } finally {
            await server.close();
        }
    });
});
