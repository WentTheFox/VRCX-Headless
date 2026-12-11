/**
 * Device ingest's ordering and cursor: a line is acknowledged once what it
 * wrote has settled, a replayed line the server already has is dropped, the
 * same line twice in one second counts twice, and only log lines move the
 * cursor.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { trackStatement } from '../../src/db/scopes.ts';
import { createDeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, hashLine, secondOf } from '../../src/ingest/device-ingest.ts';
import { batch, hello, stateEvent } from '../device/fixtures.ts';
import { fakeGame, FILE, ingestWorld, line, replayed } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';

describe('device ingest', () => {
    // A line is acknowledged, and the desktop drops it, only once its writes are stored. Passing proves the reply and
    // the device record's save wait for a statement the flow did not await.
    it('acknowledges a line only once every statement it caused has settled', async () => {
        let settle: () => void;
        const statement = new Promise<void>((resolve) => {
            settle = resolve;
        });
        let acked = false;
        // A statement the flow does not wait for, as upstream's update methods leave theirs.
        world = await ingestWorld({
            upstream: () => ({
                parseRawGameLog: (dt, type) => ({ dt, type }),
                addGameLogEntry: async () => {
                    void trackStatement(statement);
                },
                locationStore: { lastLocation: { playerList: new Map() }, setLastLocation() {} },
                runLastLocationResetFlow: async () => {},
                game: fakeGame({ setString: async () => {} }, async () => {}),
                gameLogDisabled: () => false,
                handleGameLogNotification: () => {},
                currentUserId: () => '',
                notificationsReady: () => true,
                saveMemory: () => () => {}
            })
        });
        const reply = world.send([line(T, 'event', 'x')]).then((result) => {
            acked = true;
            return result;
        });
        // Several round trips through the writer behind the line: the device record's save, had it not waited for the
        // statement, would have been stored by the end of them.
        for (let i = 0; i < 5; i++) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- each waits for the writer's queue before it
            await world.handle.sql.Execute('SELECT 1');
        }
        expect(acked).toBe(false);
        expect(await world.handle.sql.Execute('SELECT last_n FROM device')).toEqual([[0]]);
        settle();
        expect((await reply).body).toEqual({ acked: 1 });
    });

    // Two idle desktops' lines take turns. Passing proves a line whose write failed puts upstream's memory back before
    // the next line (here another desktop's) runs: put back later, it would undo what that line changed.
    it("puts a failed line's memory back before another desktop's line runs", async () => {
        const history: string[] = [];
        let memory = 'start';
        const set = (value: string) => {
            memory = value;
            history.push(value);
        };
        const failing = Promise.withResolvers<void>();
        let firstAttempt = true;
        world = await ingestWorld({
            upstream: () => ({
                parseRawGameLog: (dt, type) => ({ dt, type }),
                addGameLogEntry: async (entry: { type: string }) => {
                    set(entry.type);
                    if (entry.type === 'first' && firstAttempt) {
                        firstAttempt = false;
                        void trackStatement(failing.promise).catch(() => {});
                    }
                },
                locationStore: { lastLocation: { playerList: new Map() }, setLastLocation() {} },
                runLastLocationResetFlow: async () => {},
                game: fakeGame({ setString: async () => {} }, async () => {}),
                gameLogDisabled: () => false,
                handleGameLogNotification: () => {},
                currentUserId: () => '',
                notificationsReady: () => true,
                saveMemory: () => {
                    const saved = memory;
                    return () => set(`restored ${saved}`);
                }
            })
        });
        const first = world.send([line(T, 'first')]);
        await expect.poll(() => history).toContain('first');
        const other = hello();
        await world.channel.hello(other);
        const second = world.channel.events(batch(other, 1, [{ ...line(T, 'second'), n: 1 }]));
        for (let i = 0; i < 5; i++) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- each waits for the writer's queue before it
            await world.handle.sql.Execute('SELECT 1');
        }
        failing.reject(new Error('disk I/O error'));
        await Promise.all([first, second]);
        expect(history.indexOf('restored start')).toBeGreaterThan(-1);
        expect(history.indexOf('second')).toBeGreaterThan(history.indexOf('restored start'));
    });

    it('drops a replayed line older than the cursor, and one already counted in its second', async () => {
        world = await ingestWorld();
        await world.send([line(T1, 'event', 'a')]);
        expect(await world.rows('gamelog_event')).toBe(1);
        const reply = await world.send([replayed(T, 'event', 'older'), replayed(T1, 'event', 'a')]);
        expect(reply.body).toEqual({ acked: 3 });
        expect(world.calls.map((call) => call.type)).toEqual(['event']);
        // A replayed line in the cursor's second that the server has not seen is processed.
        await world.send([replayed(T1, 'event', 'b')]);
        expect(world.calls).toHaveLength(2);
    });

    it('processes two identical lines in one second once each', async () => {
        world = await ingestWorld();
        await world.send([line(T, 'event', 'same'), line(T, 'event', 'same')]);
        expect(world.calls).toHaveLength(2);
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.cursorHashes).toEqual({ [hashLine([FILE, T, 'event', 'same'])]: 2 });

        // A replay after a restart: the two are dropped, a third copy is new.
        await world.channel.hello({ ...world.device, stream: 'stream-2' });
        world.device.stream = 'stream-2';
        const replay = [replayed(T, 'event', 'same'), replayed(T, 'event', 'same'), replayed(T, 'event', 'same')];
        const reply = await world.channel.events({
            deviceId: world.device.deviceId,
            stream: 'stream-2',
            first: 1,
            gameRunning: false,
            steamVRRunning: false,
            events: replay.map((event, i) => Object.assign({}, event, { n: i + 1 }))
        });
        expect(reply.body).toEqual({ acked: 3 });
        expect(world.calls).toHaveLength(3);
    });

    // A replay of identical lines interrupted by a restart: the copies the replay matched before it still count, so
    // the third copy, which the server has not seen, is stored. Passing proves the matching survives a restart.
    it('stores the new copy of a line when the server restarts in the middle of a replay of its copies', async () => {
        world = await ingestWorld();
        await world.send([line(T, 'event', 'same'), line(T, 'event', 'same')]);
        const replay = { ...world.device, stream: 'stream-2' };
        await world.channel.hello(replay);
        const copy = (n: number) => batch(replay, n, [{ ...replayed(T, 'event', 'same'), n }]);
        expect((await world.channel.events(copy(1))).body).toEqual({ acked: 1 });

        // The server restarts; the device goes on with the same stream.
        const channel = createDeviceChannel(() => world.handle.sql, {
            sink: (sessions) => createDeviceIngest({ sessions, sql: () => world.handle.sql, upstream: world.upstream })
        });
        expect((await channel.hello(replay)).body).toMatchObject({ lastN: 1 });
        expect((await channel.events(copy(2))).body).toEqual({ acked: 2 });
        expect(world.calls).toHaveLength(2);
        expect((await channel.events(copy(3))).body).toEqual({ acked: 3 });
        expect(world.calls).toHaveLength(3);
    });

    // A desktop replays from the cursor after each hello, on the same stream when it only reconciles a gap, and ends
    // each replay with its `initial` state event. Passing proves a second replay of the cursor's second, with a
    // server restart before it, matches its lines afresh: both are dropped, rather than counted against the first
    // replay's matches and run again, which would store the world join and the player's join a second time.
    it('matches a later replay of the cursor second afresh, on the same stream and after a restart', async () => {
        world = await ingestWorld();
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T, 'player-joined', 'Player 1', 'usr_1')];
        const again = lines.map((event) => ({ ...event, replay: true }));
        await world.send(lines);
        const { n: _n, ...foundStopped } = { ...stateEvent(0, false, T1), initial: true };
        await world.send([...again, foundStopped]);
        expect(world.calls).toHaveLength(2);
        const leftRows = () =>
            world.handle.sql.Execute(
                "SELECT created_at, display_name FROM gamelog_join_leave WHERE type = 'OnPlayerLeft'"
            );
        // The game found stopped ended the play at its last line: Player 1's one "left" row.
        expect(await leftRows()).toEqual([[T, 'Player 1']]);
        await world.restart();
        await world.send(again);
        expect(world.calls).toHaveLength(2);
        expect(await leftRows()).toEqual([[T, 'Player 1']]);
    });

    it('moves n but not the cursor for a state event', async () => {
        world = await ingestWorld();
        await world.send([line(T, 'event', 'a')]);
        const reply = await world.channel.events({
            deviceId: world.device.deviceId,
            stream: world.device.stream,
            first: 2,
            gameRunning: false,
            steamVRRunning: false,
            events: [stateEvent(2, false, T1)]
        });
        expect(reply.body).toEqual({ acked: 2 });
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.cursorSecond).toBe(T);
        expect(device.lastN).toBe(2);
    });

    it('acknowledges a line and moves the cursor with the game log disabled', async () => {
        world = await ingestWorld();
        world.settings.gameLogDisabled = true;
        expect((await world.send([line(T1, 'event', 'a')])).body).toEqual({ acked: 1 });
        expect(await world.rows('gamelog_event')).toBe(0);
        expect(world.channel.registry.get(world.device.deviceId).cursorSecond).toBe(T1);
    });

    it('reads device-only types without passing them on, and hands notifications to the notification source', async () => {
        world = await ingestWorld();
        const reply = await world.send([
            line(T, 'avatar-change', 'Player', 'Avatar'),
            line(T, 'vrc-quit'),
            line(T, 'notification', '{"id":"not_line"}'),
            { kind: 'notification-log', item: [FILE, T1, 'notification', '{"id":"not_backfill"}'] } as any
        ]);
        expect(reply.body).toEqual({ acked: 4 });
        expect(world.calls).toEqual([]);
        expect(world.notifications).toEqual([
            { dt: T, json: '{"id":"not_line"}' },
            { dt: T1, json: '{"id":"not_backfill"}' }
        ]);
        // Both were stored before they were acknowledged; only the line moved the cursor.
        expect(await world.rows('notification_delivery')).toBe(2);
        expect(world.channel.registry.get(world.device.deviceId).cursorSecond).toBe(T);
    });

    it('keeps a notification, and what follows it, waiting until the server has signed in', async () => {
        world = await ingestWorld();
        // The events from the notification on, numbered from 2, as the device sends them again.
        const waiting = () =>
            batch(world.device, 2, [
                { ...line(T, 'notification', '{"id":"not_line"}'), n: 2 },
                { ...line(T1, 'event', 'after'), n: 3 },
                { kind: 'notification-log', n: 4, item: [FILE, T1, 'notification', '{"id":"not_backfill"}'] }
            ]);
        world.settings.signedIn = false;
        const before = await world.send([
            line(T, 'event', 'before'),
            line(T, 'notification', '{"id":"not_line"}'),
            line(T1, 'event', 'after')
        ]);
        expect(before.body).toEqual({ acked: 1, wait: true });
        const backfill = await world.channel.events(waiting());
        expect(backfill.body).toEqual({ acked: 1, wait: true });
        expect(world.notifications).toEqual([]);

        world.settings.signedIn = true;
        const after = await world.channel.events(waiting());
        expect(after.body).toEqual({ acked: 4 });
        expect(world.notifications.map((entry) => entry.json)).toEqual(['{"id":"not_line"}', '{"id":"not_backfill"}']);
        expect(await world.rows('gamelog_event')).toBe(2);
    });

    it('hands no notification line on with the game log disabled, but still a backfilled one', async () => {
        world = await ingestWorld();
        world.settings.gameLogDisabled = true;
        await world.send([
            line(T, 'notification', '{"id":"not_line"}'),
            { kind: 'notification-log', item: [FILE, T1, 'notification', '{"id":"not_backfill"}'] } as any
        ]);
        expect(world.notifications.map((entry) => entry.json)).toEqual(['{"id":"not_backfill"}']);
    });

    it('carries the location from line to line in the device context, apart from the shared one', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T1, 'event', 'after')
        ]);
        expect(world.calls.map((call) => call.location)).toEqual(['wrld_a:1', 'wrld_a:1', 'wrld_a:1']);
        expect(world.calls[2].players).toEqual(['usr_1']);
        // The shared value is what it was.
        expect(world.locationStore.lastLocation.location).toBe('shared');
        expect(world.locationStore.lastLocation.playerList.size).toBe(0);
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.replayContext).toMatchObject({
            location: 'wrld_a:1',
            file: FILE,
            players: [{ userId: 'usr_1' }]
        });
    });

    it('sets aside a line past the 1,000 one second can count, and goes on to the next', async () => {
        world = await ingestWorld();
        const events = Array.from({ length: 1001 }, (_, i) => line(T, 'event', `e${i}`));
        // Two batches: the server accepts at most 1,000 events in one.
        await world.send(events.slice(0, 1000));
        const reply = await world.send([...events.slice(1000), line(T1, 'event', 'next')]);
        expect(reply.body).toEqual({ acked: 1002 });
        expect(world.calls.filter((call) => call.type === 'event')).toHaveLength(1001);
        expect(world.channel.registry.get(world.device.deviceId).cursorSecond).toBe(T1);
        const health = await world.channel.health();
        expect(health.devices[0].deadLetters.overflow).toMatchObject({ count: 1 });
        expect(health.devices[0].fault).toBeNull();
        // A thousand lines, each through the writer worker.
    }, 30_000);
});

describe('secondOf', () => {
    it('reads LogWatcher times as UTC seconds', () => {
        expect(secondOf('2026-02-21T14:30:12.345Z')).toBe('2026-02-21T14:30:12.000Z');
        expect(secondOf('not a time')).toBeNull();
        expect(secondOf('')).toBeNull();
    });
});
