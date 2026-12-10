/**
 * An open session is the server's game: it opens and stops through
 * upstream's flows, stamped with the device's time where upstream would read
 * the server's clock; its lines run in the shared stores; it starts in the
 * instance the seed decision chose; and a close the server stamped records
 * its "left" rows.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { FILE, ingestWorld, line, replayed } from '../ingest/fixtures.ts';
import { stateEvent } from './fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const T9 = '2026-12-10T10:00:09.000Z';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const state = (gameRunning: boolean, at: string, fields: { initial?: boolean; steamVRRunning?: boolean } = {}) => {
    const { n: _n, ...event } = { ...stateEvent(0, gameRunning, at), initial: false, ...fields };
    return event;
};

const device = () => world.channel.registry.get(world.device.deviceId);

async function leftRows() {
    return world.handle.sql.Execute(
        "SELECT id, created_at, display_name FROM gamelog_join_leave WHERE type = 'OnPlayerLeft' ORDER BY id"
    );
}

describe('a session drives the server’s game state', () => {
    it('opens through the game-running flow, with the session’s start at the device’s time', async () => {
        world = await ingestWorld();
        await world.send([state(true, T, { steamVRRunning: true })]);
        expect(world.game.gameStore.isGameRunning).toBe(true);
        expect(world.game.flowCalls).toEqual([{ running: true, steamVR: true }]);
        expect(world.game.user.$online_for).toBe(Date.parse(T));
        expect(world.game.user.$previousAvatarSwapTime).toBe(Date.parse(T));
    });

    it('clears an instance the API path set without writing, before the flow ends it', async () => {
        world = await ingestWorld();
        world.locationStore.setLastLocation({
            date: Date.parse(T),
            location: 'wrld_api:1',
            name: '',
            playerList: new Map([['usr_9', { displayName: 'Player 9', userId: 'usr_9', joinTime: Date.parse(T) }]]),
            friendList: new Map()
        });
        await world.send([state(true, T1)]);
        expect(await leftRows()).toEqual([]);
        expect(world.locationStore.lastLocation).toMatchObject({ location: '' });
    });

    it('runs the session’s lines in the shared state, with upstream’s live location', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'location', 'wrld_b:1', 'World B')
        ]);
        expect(world.calls.map((call) => [call.type, call.location])).toEqual([
            ['location', ''],
            ['player-joined', 'wrld_a:1'],
            ['location', 'wrld_a:1']
        ]);
        // Upstream's own world change ended the first instance, once.
        expect((await leftRows()).map((row) => row.slice(1))).toEqual([[T2, 'Player 1']]);
        expect(world.locationStore.lastLocation).toMatchObject({ location: 'wrld_b:1' });
        expect(device().replayContext).toMatchObject({ location: 'wrld_b:1', file: FILE, lastLineAt: T2 });
    });

    it('stops at the device’s time: the instance, the session length and the offline time', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            state(false, T9)
        ]);
        expect(world.game.gameStore.isGameRunning).toBe(false);
        // The flow's own reset, with no time, found the instance ended and wrote nothing.
        expect((await leftRows()).map((row) => row.slice(1))).toEqual([[T9, 'Player 1']]);
        expect(world.game.gameStore.lastSession).toEqual({ durationMs: 9000, offlineAt: Date.parse(T9) });
        expect(await world.handle.configRepository.getString('VRCX_lastGameSessionMs')).toBe('9000');
        expect(await world.handle.configRepository.getString('VRCX_lastGameOfflineAt')).toBe(String(Date.parse(T9)));
        expect(world.game.user.$offline_for).toBe(Date.parse(T9));
        expect(device().replayContext).toMatchObject({ location: '', players: [], file: FILE });
    });

    it('stops an initial event’s stop at the session’s last line', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'event', 'the last line'),
            state(false, T9, { initial: true })
        ]);
        expect((await leftRows()).map((row) => row.slice(1))).toEqual([[T2, 'Player 1']]);
        expect(world.game.user.$offline_for).toBe(Date.parse(T2));
    });

    it('passes a SteamVR change to the flow', async () => {
        world = await ingestWorld();
        await world.send([state(true, T), state(true, T1, { steamVRRunning: true })]);
        expect(world.game.flowCalls.at(-1)).toEqual({ running: true, steamVR: true });
        expect(world.game.gameStore.isSteamVRRunning).toBe(true);
    });

    it('starts in the replay’s instance when it is the play now running', async () => {
        world = await ingestWorld();
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1'),
            state(true, T2, { initial: true })
        ]);
        expect(device().seed).toMatchObject({ rule: 'context' });
        expect(world.locationStore.lastLocation.location).toBe('wrld_a:1');
        expect([...world.locationStore.lastLocation.playerList.keys()]).toEqual(['usr_1']);
        // The first live world change ends it, as the desktop's would.
        await world.send([line(T9, 'location', 'wrld_b:1', 'World B')]);
        expect((await leftRows()).map((row) => row.slice(1))).toEqual([[T9, 'Player 1']]);
    });

    it('starts in the instance rebuilt from the stored rows for a start the database already holds', async () => {
        world = await ingestWorld();
        // Rows of lines the server processed before the start event reached it.
        await world.handle.sql.ExecuteNonQuery(
            'INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) ' +
                "VALUES (@at, 'wrld_a:1', 'wrld_a', 'World A', 0, '')",
            { '@at': T1 }
        );
        await world.handle.sql.ExecuteNonQuery(
            'INSERT INTO gamelog_join_leave (created_at, type, display_name, location, user_id, time) ' +
                "VALUES (@at, 'OnPlayerJoined', 'Player 1', 'wrld_a:1', 'usr_1', 0)",
            { '@at': T1 }
        );
        device().cursorSecond = T1;
        await world.send([state(true, T)]);
        expect(device().seed).toMatchObject({ rule: 'database' });
        expect(world.locationStore.lastLocation).toMatchObject({ location: 'wrld_a:1', date: Date.parse(T1) });
        expect([...world.locationStore.lastLocation.playerList.keys()]).toEqual(['usr_1']);
        expect(world.game.lookedUp).toEqual(['usr_1']);
        expect(world.game.loadedCount).toBe(1);
        expect(device().replayContext).toMatchObject({ location: 'wrld_a:1', players: [{ userId: 'usr_1' }] });
    });

    it('starts with no instance when the replay’s is an earlier play’s', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T1, 'vrc-quit'),
            state(true, T2, { initial: true })
        ]);
        expect(device().seed).toMatchObject({ rule: 'nothing' });
        expect(world.locationStore.lastLocation.location).toBe('');
        expect(world.locationStore.lastLocation.playerList.size).toBe(0);
    });

    it('records the "left" rows of a close the server stamped, and none of the device’s own', async () => {
        world = await ingestWorld();
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T1, 'player-joined', 'Player 1', 'usr_1')];
        await world.send([state(true, T), ...lines, state(false, T2)]);
        expect(await world.handle.sql.Execute('SELECT COUNT(*) FROM device_api_location')).toEqual([[0]]);

        await world.send([state(true, T9), line(T9, 'player-joined', 'Player 2', 'usr_2')]);
        expect(await world.channel.releaseSeat(world.device.deviceId)).toEqual({ released: true });
        const [, released] = await leftRows();
        expect(released[2]).toBe('Player 2');
        expect(await world.handle.sql.Execute('SELECT id, kind FROM device_api_location')).toEqual([
            [released[0], 'serverClose']
        ]);
        expect(world.game.gameStore.isGameRunning).toBe(false);
    });

    // A close by a rule or a person does not stop the game: a reconnect with nothing new in the log must reopen the
    // session in the instance it was in, or the next joins are stored with no location. Passing proves the reopened
    // session has the location and none of the players whose stays the close ended, so their leaves add no row.
    it('reopens a session the server closed in the instance it was in, without the players it ended', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        expect(await world.channel.releaseSeat(world.device.deviceId)).toEqual({ released: true });
        await world.send([
            state(true, T9, { initial: true }),
            line(T9, 'player-left', 'Player 1', 'usr_1'),
            line(T9, 'player-joined', 'Player 2', 'usr_2')
        ]);
        expect(device().seed).toMatchObject({ rule: 'context' });
        expect(world.locationStore.lastLocation).toMatchObject({ location: 'wrld_a:1', name: 'World A' });
        expect((await leftRows()).map((row) => row[2])).toEqual(['Player 1']);
        expect(
            await world.handle.sql.Execute(
                "SELECT location FROM gamelog_join_leave WHERE display_name = 'Player 2' AND type = 'OnPlayerJoined'"
            )
        ).toEqual([['wrld_a:1']]);
    });

    // The kept location and the ended players must be what the server stores, not only what it holds: after a
    // restart the reopen reads the stored context. Passing proves a restart between a release or a close rule and
    // the reopen seeds the location without the players, so Player 1's leave adds no second "left" row.
    it.each([
        ['a release', () => world.channel.releaseSeat(world.device.deviceId).then((reply) => reply.released)],
        [
            'a close rule',
            () =>
                world.channel.closeSession(world.device.deviceId, {
                    why: 'VRChat shows the account offline',
                    at: T2,
                    seen: 'server'
                })
        ]
    ])('reopens in the kept instance after %s and a server restart, without the players it ended', async (_, close) => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        expect(await close()).toBe(true);
        await world.restart();
        await world.send([state(true, T9, { initial: true }), line(T9, 'player-left', 'Player 1', 'usr_1')]);
        expect(device().seed).toMatchObject({ rule: 'context' });
        expect(world.locationStore.lastLocation).toMatchObject({ location: 'wrld_a:1' });
        expect(world.locationStore.lastLocation.playerList.size).toBe(0);
        expect((await leftRows()).map((row) => row[2])).toEqual(['Player 1']);
    });

    // The location a server close keeps belongs to that play only. Passing proves a device that then reports its game
    // stopped ends it, so the next play starts with no instance rather than the old one.
    it('forgets the kept location once the device reports its game stopped', async () => {
        world = await ingestWorld();
        await world.send([state(true, T), line(T, 'location', 'wrld_a:1', 'World A')]);
        expect(await world.channel.releaseSeat(world.device.deviceId)).toEqual({ released: true });
        await world.send([state(false, T2, { initial: true }), state(true, T9)]);
        expect(device().seed).toMatchObject({ rule: 'nothing' });
        expect(world.locationStore.lastLocation.location).toBe('');
    });

    it('closes through the flows when its replayed lines move to a new file', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            { ...replayed(T9, 'event', 'the next launch'), item: ['output_log_next.txt', T9, 'event', 'next'] }
        ]);
        expect(device().sessionOpen).toBe(false);
        expect(world.game.gameStore.isGameRunning).toBe(false);
        expect((await leftRows()).map((row) => row.slice(1))).toEqual([[T1, 'Player 1']]);
    });

    // A desktop does not put upstream's state back when a line throws, so neither does the server: passing proves the
    // session goes on from the state the line left, and the line is set aside as a dead letter.
    it('keeps the shared state a session’s line that throws left', async () => {
        world = await ingestWorld();
        await world.send([
            state(true, T),
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        world.settings.during = (gameLog) => {
            if (gameLog.type === 'event') {
                world.locationStore.lastLocation.playerList.clear();
                throw new Error('a line that throws halfway');
            }
        };
        await world.send([line(T2, 'event', 'boom')]);
        expect([...world.locationStore.lastLocation.playerList.keys()]).toEqual([]);
        expect((await world.channel.health()).devices[0].deadLetters.threw).toMatchObject({ count: 1 });
    });

    it('waits another device’s lines while the session is open', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        const { batch, hello } = await import('./fixtures.ts');
        const other = hello();
        await world.channel.hello(other);
        const reply = await world.channel.events(batch(other, 1, [{ ...line(T1, 'event', 'x'), n: 1 }]));
        expect(reply.body).toMatchObject({ wait: true });
    });
});
