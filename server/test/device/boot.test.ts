/**
 * A session left open across a server restart: the stored flag makes the
 * game running again before the server signs in, without the flow, so the
 * API path's early return holds during start-up; the session is detached
 * until its device says hello; device requests wait for the instance's
 * rebuild; and a flag another server version stored is ignored.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createDeviceChannel } from '../../src/device/channel.ts';
import { createBootRestore, type FriendsList } from '../../src/ingest/boot-restore.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { ingestWorld } from '../ingest/fixtures.ts';
import { hello, signedInServer, stateEvent } from './fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T9 = '2026-12-10T10:00:09.000Z';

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
    let ingest: DeviceIngest = null;
    const channel = createDeviceChannel(() => world.handle.sql, {
        sessionMinor,
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql: () => world.handle.sql,
                upstream: world.upstream
            });
            return ingest;
        }
    });
    return { channel, ingest, sink: () => ingest };
}

/** The server process restarting: upstream's stores start again with the game not running. */
function newProcess() {
    world.game.gameStore.setIsGameRunning(false);
    world.game.gameStore.lastSession = null;
    delete world.game.user.$online_for;
    delete world.game.user.$previousAvatarSwapTime;
    world.game.flowCalls.length = 0;
}

/** A friends list the test loads by hand. */
function friendsList(loadedAtStart: boolean): FriendsList & { load(): void } {
    let loaded = loadedAtStart;
    const waiting: (() => void)[] = [];
    return {
        loaded: async () => loaded,
        onLoaded(onLoaded) {
            if (loaded) {
                onLoaded();
            } else {
                waiting.push(onLoaded);
            }
            return () => waiting.splice(0);
        },
        load() {
            loaded = true;
            for (const onLoaded of waiting.splice(0)) {
                onLoaded();
            }
        }
    };
}

/**
 * Waits for the device's turn: a rebuild a callback started runs in that turn, so once this returns any rebuild queued
 * before it has finished.
 */
const settled = (channel: { inTurn: (id: string, fn: () => Promise<void>) => Promise<void> }) =>
    channel.inTurn(world.device.deviceId, async () => {});

describe('a session left open across a restart', () => {
    it('sets the game-running flag at the restore, without the flow, and is detached', async () => {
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

    it('rebuilds the instance the session was in', async () => {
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

    // A player who leaves, rejoins and leaves in one second has one "left" row stored, as upstream's unique key keeps
    // one: the rows read join, left, join. Passing proves the rebuild takes the player list saved with the cursor, so
    // the player is not put back, and the session's end writes no "left" row an uninterrupted run would not.
    it('keeps out a player who left twice in one second', async () => {
        world = await ingestWorld();
        const line = (dt: string, type: string, ...args: string[]) => ({
            kind: 'log' as const,
            replay: false,
            item: ['output_log.txt', dt, type, ...args]
        });
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T, 'player-joined', 'Player 1', 'usr_1'),
            line(T1, 'player-left', 'Player 1', 'usr_1'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T1, 'player-left', 'Player 1', 'usr_1')
        ]);
        expect(await world.rows('gamelog_join_leave')).toBe(3);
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
        expect([...world.locationStore.lastLocation.playerList.keys()]).toEqual([]);
    });
});

describe('a rebuild that throws', () => {
    // A rebuild is the server's own work, not a line of the desktop's: one that throws halfway must not leave a half-
    // rebuilt instance. Passing proves the stored context and the shared instance stay as they were before it.
    it('keeps the stored context and leaves the instance as it was', async () => {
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
        world.game.players.loaded = () => {
            throw new Error('Upstream threw after the instance was installed');
        };
        const { channel, ingest } = restarted();
        const device = await ingest.restoreAtBoot(channel.registry);
        const stored = structuredClone(device.replayContext);
        await channel.inTurn(device.id, () => ingest.rebuildSession(device));
        expect(device.replayContext).toEqual(stored);
        expect(world.locationStore.lastLocation.location).toBe('');
    });
});

describe('the length of a session left open across a restart', () => {
    it('is measured from the session’s start once rebuilt after sign-in', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        newProcess();
        const { channel, ingest } = restarted();
        const device = await ingest.restoreAtBoot(channel.registry);
        await channel.inTurn(device.id, () => ingest.rebuildSession(device));
        expect(world.game.user).toMatchObject({ $online_for: Date.parse(T), $previousAvatarSwapTime: Date.parse(T) });
        await channel.sessions.close(device, { why: 'game stopped', at: T9, seen: 'device' });
        expect(world.game.gameStore.lastSession).toEqual({ durationMs: 9_000, offlineAt: Date.parse(T9) });
        expect(await world.handle.configRepository.getString('VRCX_lastGameSessionMs')).toBe('9000');
    });

    it('is measured from the stored start when it closes before any sign-in', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        newProcess();
        const { channel, ingest } = restarted();
        const device = await ingest.restoreAtBoot(channel.registry);
        await channel.sessions.close(device, { why: 'game stopped', at: T9, seen: 'device' });
        expect(world.game.gameStore.lastSession).toEqual({ durationMs: 9_000, offlineAt: Date.parse(T9) });
    });
});

describe('a restored session rebuilt before the friends list loaded', () => {
    const inInstance = async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            { kind: 'log' as const, replay: false, item: ['output_log.txt', T, 'location', 'wrld_a:1', 'World A'] },
            { kind: 'log' as const, replay: false, item: ['output_log.txt', T1, 'player-joined', 'Friend', 'usr_f'] }
        ]);
        newProcess();
        world.game.friends.clear();
    };

    // Device requests are refused from the restore until the first rebuild, so no line runs before its instance is back.
    it('is rebuilt again once the list loads, with its friends, holding device requests until the first rebuild', async () => {
        await inInstance();
        const { channel, sink } = restarted();
        const friends = friendsList(false);
        const boot = createBootRestore(channel, sink, friends);
        expect(channel.held()).toBe(false);
        await boot.restoreAtBoot();
        expect(channel.held()).toBe(true);
        await boot.rebuildAfterSignIn(false);
        expect(channel.held()).toBe(false);
        expect(world.locationStore.lastLocation.friendList.size).toBe(0);
        world.game.friends.add('usr_f');
        friends.load();
        await settled(channel);
        expect([...world.locationStore.lastLocation.friendList.keys()]).toEqual(['usr_f']);
        expect(world.game.loadedCount).toBe(2);
    });

    it('is not rebuilt again once its session has closed', async () => {
        await inInstance();
        const { channel, sink } = restarted();
        const friends = friendsList(false);
        const boot = createBootRestore(channel, sink, friends);
        await boot.restoreAtBoot();
        await boot.rebuildAfterSignIn(false);
        await channel.sessions.close(channel.seat.holder(), { why: 'game stopped', at: T9, seen: 'device' });
        friends.load();
        await settled(channel);
        expect(world.game.loadedCount).toBe(1);
    });

    it('is rebuilt once when the list had loaded', async () => {
        await inInstance();
        world.game.friends.add('usr_f');
        const { channel, sink } = restarted();
        const boot = createBootRestore(channel, sink, friendsList(true));
        await boot.restoreAtBoot();
        await boot.rebuildAfterSignIn(true);
        await settled(channel);
        expect([...world.locationStore.lastLocation.friendList.keys()]).toEqual(['usr_f']);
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
