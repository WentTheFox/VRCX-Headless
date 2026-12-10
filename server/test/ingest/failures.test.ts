/**
 * What ingest does with a line it cannot process: one that throws is stored
 * as a dead letter and passed; one whose write fails is tried again, then
 * stored as a dead letter; and if even the dead letter cannot be stored,
 * ingest stops and acknowledges nothing more.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { IngestStopped } from '../../src/ingest/device-ingest.ts';
import { ingestWorld, line } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';

async function deadLetters() {
    return world.handle.sql.Execute('SELECT kind, n, attempts, line FROM device_dead_letter ORDER BY id');
}

describe('ingest failures', () => {
    it('stores a line that throws as a dead letter, acknowledges it, and goes on from the context before it', async () => {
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
        expect(world.ingest.deadLetters.threw).toBe(1);
        // The next line ran in the context the location line left.
        expect(world.calls.at(-1)).toMatchObject({ type: 'event', location: 'wrld_a:1' });
        expect(world.channel.registry.get(world.device.deviceId).cursorSecond).toBe(T2);
        const health = await world.channel.health();
        expect(health.devices[0].deadLetters.threw.count).toBe(1);
    });

    it('rolls back what a line that throws wrote, and stores its dead letter with its place in the stream', async () => {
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
        expect(await world.handle.sql.Execute('SELECT data FROM gamelog_event ORDER BY id')).toEqual([['before']]);
        expect((await deadLetters()).map((letter) => letter.slice(0, 2))).toEqual([['threw', 2]]);
        const [[lastN, cursorSecond]] = await world.handle.sql.Execute(
            'SELECT last_n, cursor_second FROM device WHERE id = @id',
            { '@id': world.device.deviceId }
        );
        expect([lastN, cursorSecond]).toEqual([2, T1]);
    });

    it('writes a line again on the retry after its transaction rolled back', async () => {
        let failSave = true;
        let real: any = null;
        // The line's own statements succeed, and the save of its place in the stream fails once: the commit is lost.
        const sql = () =>
            new Proxy(real, {
                get(target, prop) {
                    const value = Reflect.get(target, prop, target);
                    if (prop !== 'ExecuteNonQuery') {
                        return typeof value === 'function' ? value.bind(target) : value;
                    }
                    return (statement: string, args: Record<string, unknown> | null) => {
                        if (
                            failSave &&
                            statement.startsWith('INSERT OR REPLACE INTO device (') &&
                            args?.['@lastN'] === 2
                        ) {
                            failSave = false;
                            return Promise.reject(new Error('disk I/O error'));
                        }
                        return value.call(target, statement, args);
                    };
                }
            });
        world = await ingestWorld({ sql: () => sql() });
        real = world.handle.sql;
        const reply = await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'video-play', 'https://example.invalid/video', 'Player 1')
        ]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(failSave).toBe(false);
        // Upstream's memory of the video playing was put back with the rollback, so the retry stored its row.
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
        expect(world.ingest.deadLetters.storage).toBe(1);
        expect(await world.rows('gamelog_join_leave')).toBe(1);
    });

    it('stops, acknowledging nothing more, when the dead letter cannot be stored', async () => {
        world = await ingestWorld();
        await world.send([line(T, 'event', 'stored')]);
        await world.handle.sql.ExecuteNonQuery('DROP TABLE gamelog_event');
        await world.handle.sql.ExecuteNonQuery('DROP TABLE device_dead_letter');
        await expect(world.send([line(T1, 'event', 'lost'), line(T2, 'event', 'next')])).rejects.toBeInstanceOf(
            IngestStopped
        );
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.lastN).toBe(1);
        expect(device.cursorSecond).toBe(T);
        expect(world.ingest.faultOf(world.device.deviceId)).toMatch(/dead letter could not be stored/);
    });
});
