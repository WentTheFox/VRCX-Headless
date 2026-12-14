/**
 * What ingest does with a line it cannot process: one that throws is stored
 * as a dead letter and passed; one whose write fails is tried again, then
 * stored as a dead letter; and if even the dead letter cannot be stored,
 * ingest stops and acknowledges nothing more.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { stateEvent } from '../device/fixtures.ts';
import { ingestWorld, line } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    vi.restoreAllMocks();
    await world?.close();
    world = null;
});

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const T3 = '2026-12-10T10:00:03.000Z';
const T4 = '2026-12-10T10:00:04.000Z';

async function deadLetters() {
    return world.handle.sql.Execute('SELECT kind, n, attempts, line FROM device_dead_letter ORDER BY id');
}

describe('ingest failures', () => {
    it('stores a line that throws as a dead letter, acknowledges it, and goes on from the context it left', async () => {
        world = await ingestWorld();
        const reply = await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'video-play', 'https://example.invalid/%E0%A4%A', 'Player 1'),
            line(T2, 'event', 'after')
        ]);
        expect(reply.body).toEqual({ acked: 3 });
        const letters = await deadLetters();
        expect(letters).toHaveLength(1);
        expect(letters[0].slice(0, 3)).toEqual(['threw', 2, 1]);
        expect(JSON.parse(letters[0][3])[2]).toBe('video-play');
        // The next line ran in the context the location line left.
        expect(world.calls.at(-1)).toMatchObject({ type: 'event', location: 'wrld_a:1' });
        expect(world.channel.registry.get(world.device.deviceId).cursorSecond).toBe(T2);
        const health = await world.channel.health();
        expect(health.devices[0].deadLetters.threw.count).toBe(1);
    });

    // A line that throws keeps what it wrote before it threw, as on a desktop; it is set aside, and the stream's
    // record says it was processed, so it is not run again.
    it('keeps what a line that throws wrote before it threw, and saves its place in the stream', async () => {
        world = await ingestWorld();
        const { database } = world.handle;
        world.settings.during = async (gameLog) => {
            if (gameLog.event === 'half') {
                await database.addGamelogEventToDatabase({ created_at: gameLog.dt, type: 'Event', data: 'half' });
                throw new Error('Upstream threw after a write');
            }
        };
        const reply = await world.send([line(T, 'event', 'before'), line(T1, 'event', 'half')]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(await world.handle.sql.Execute('SELECT data FROM gamelog_event ORDER BY id')).toEqual([
            ['before'],
            ['half']
        ]);
        expect((await deadLetters()).map((letter) => letter.slice(0, 2))).toEqual([['threw', 2]]);
        const [[lastN, cursorSecond]] = await world.handle.sql.Execute(
            'SELECT last_n, cursor_second FROM device WHERE id = @id',
            { '@id': world.device.deviceId }
        );
        expect([lastN, cursorSecond]).toEqual([2, T1]);
    });

    // Upstream's memory is not put back on a desktop when a line throws, and its rows stay: a world change that throws
    // after ending the instance has written the players' "left" rows and moved to the new world. Passing proves the
    // server goes on from that state too: the next join is stored in the new world, and a player of the old instance
    // leaving adds no second "left" row. Put back, the join would carry the old world and the leave be stored twice.
    it.each([
        ['with no session open', false],
        ['in an open session', true]
    ])('goes on from the state a line that throws left, %s', async (_, session) => {
        world = await ingestWorld();
        const { database } = world.handle;
        // The facade is upstream's one module object, shared by every test's database: the spy is restored after.
        const addLocation = database.addGamelogLocationToDatabase.bind(database);
        vi.spyOn(database, 'addGamelogLocationToDatabase').mockImplementation(
            (entry: { location: string }, ...rest) => {
                if (entry.location === 'wrld_b:1') {
                    throw new Error('Upstream threw after ending the instance');
                }
                return addLocation(entry, ...rest);
            }
        );
        const opened = session ? [stateEvent(0, true, T)] : [];
        await world.send([
            ...opened,
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'location', 'wrld_b:1', 'World B'),
            line(T3, 'player-joined', 'Player 2', 'usr_2'),
            line(T4, 'player-left', 'Player 1', 'usr_1')
        ]);
        expect((await deadLetters()).map((letter) => letter[0])).toEqual(['threw']);
        expect(
            await world.handle.sql.Execute('SELECT type, display_name, location FROM gamelog_join_leave ORDER BY id')
        ).toEqual([
            ['OnPlayerJoined', 'Player 1', 'wrld_a:1'],
            ['OnPlayerLeft', 'Player 1', 'wrld_a:1'],
            ['OnPlayerJoined', 'Player 2', 'wrld_b:1']
        ]);
    });

    // A write of a video line fails once. Upstream remembers the last video URL before writing, so without its
    // memory put back the retry would take the video for the one already playing and store nothing. Passing proves
    // ingest puts that memory back before the retry (the stand-in's memory here; the real stores' is tested in
    // line-memory.test.ts).
    it('stores a video line on the retry after its write failed', async () => {
        world = await ingestWorld();
        const { sql } = world.handle;
        let attempts = 0;
        // The table is away for the first attempt only, so its insert fails once.
        world.settings.during = async (gameLog) => {
            if (gameLog.type === 'video-play') {
                attempts++;
                await sql.ExecuteNonQuery(
                    attempts === 1
                        ? 'ALTER TABLE gamelog_video_play RENAME TO gamelog_video_play_away'
                        : 'ALTER TABLE gamelog_video_play_away RENAME TO gamelog_video_play'
                );
            }
        };
        const reply = await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'video-play', 'https://example.invalid/video', 'Player 1')
        ]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(attempts).toBe(2);
        expect(await world.handle.sql.Execute('SELECT video_url FROM gamelog_video_play')).toEqual([
            ['https://example.invalid/video']
        ]);
        expect(await deadLetters()).toEqual([]);
    });

    it('tries a line whose write fails five more times, then stores it as a storage dead letter', async () => {
        world = await ingestWorld();
        await world.handle.sql.ExecuteNonQuery('DROP TABLE gamelog_event');
        const reply = await world.send([line(T, 'event', 'unstorable'), line(T1, 'player-joined', 'P', 'usr_1')]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(world.calls.filter((call) => call.type === 'event')).toHaveLength(6);
        const letters = await deadLetters();
        expect(letters.map((letter) => letter.slice(0, 3))).toEqual([['storage', 1, 6]]);
        expect((await world.channel.health()).devices[0].deadLetters.storage).toMatchObject({ count: 1 });
        expect(await world.rows('gamelog_join_leave')).toBe(1);
    });

    it('stops, acknowledging nothing more, when the dead letter cannot be stored', async () => {
        world = await ingestWorld();
        await world.send([line(T, 'event', 'stored')]);
        await world.handle.sql.ExecuteNonQuery('DROP TABLE gamelog_event');
        await world.handle.sql.ExecuteNonQuery('DROP TABLE device_dead_letter');
        const failed = await world.send([line(T1, 'event', 'lost'), line(T2, 'event', 'next')]);
        expect(failed.status).toBe(500);
        expect(failed.body).toMatchObject({ ok: false, acked: 1 });
        expect((failed.body as { error: string }).error).toMatch(/dead letter could not be stored/);
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.lastN).toBe(1);
        expect(device.cursorSecond).toBe(T);
        expect(world.ingest.faultOf(world.device.deviceId)).toMatch(/dead letter could not be stored/);
    });
});
