/**
 * Which instance a session starts in: the replay's, when it is the play now
 * running; the stored rows', for a start the device saw after a location was
 * stored; otherwise none, never an earlier play's.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { decideSeed, newestDeviceLocationAt } from '../../src/device/seed.ts';
import { recordApiRow } from '../../src/device/store.ts';
import { stateEvent } from './fixtures.ts';
import { FILE, ingestWorld, line, lineIn } from '../ingest/fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const OTHER_FILE = 'output_log_2026-12-10_11-00-00.txt';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const state = (gameRunning: boolean, at: string, initial = false) => {
    const { n: _n, ...event } = { ...stateEvent(0, gameRunning, at), initial };
    return event;
};

const device = () => world.channel.registry.get(world.device.deviceId);

describe('seeding a session', () => {
    it('starts from the replay context when its location is from the current file, with no quit', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            state(true, T2, true)
        ]);
        expect(device().seed).toMatchObject({ rule: 'context' });
        expect(device().replayContext).toMatchObject({ location: 'wrld_a:1', players: [{ userId: 'usr_1' }] });
    });

    it('starts with nothing when the location is from an earlier play', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            lineIn(OTHER_FILE, T2, 'event', 'a new launch'),
            state(true, T2, true)
        ]);
        expect(device().seed).toMatchObject({ rule: 'nothing' });
        expect(device().replayContext).toMatchObject({ location: '', players: [], file: OTHER_FILE });
    });

    it('starts with nothing after a live quit, and clears the context without writing', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T1, 'vrc-quit'),
            state(true, T2, true)
        ]);
        expect(device().seed).toMatchObject({ rule: 'nothing' });
        expect(device().replayContext).toMatchObject({ location: '', players: [], file: FILE });
        expect(
            (
                await world.handle.sql.Execute("SELECT COUNT(*) FROM gamelog_join_leave WHERE type = 'OnPlayerLeft'")
            )[0][0]
        ).toBe(0);
    });
});

describe('the seed decision', () => {
    const none = async () => null;

    it('reads the database only for a start the device saw', async () => {
        let asked = 0;
        const newest = async () => {
            asked++;
            return T2;
        };
        expect(await decideSeed({ context: null, initial: true, at: T }, newest)).toMatchObject({ rule: 'nothing' });
        expect(asked).toBe(0);
        expect(await decideSeed({ context: null, initial: false, at: T }, newest)).toMatchObject({ rule: 'database' });
        expect(await decideSeed({ context: null, initial: false, at: T }, none)).toMatchObject({ rule: 'nothing' });
    });

    it('takes no database row from before the start', async () => {
        expect(await decideSeed({ context: null, initial: false, at: T2 }, async () => T)).toMatchObject({
            rule: 'nothing'
        });
    });

    it('finds the newest location a device’s log wrote, skipping the API path’s', async () => {
        world = await ingestWorld();
        const insert = (id: number, at: string) =>
            world.handle.sql.ExecuteNonQuery(
                'INSERT INTO gamelog_location (id, created_at, location, world_id, world_name, time, group_name) ' +
                    "VALUES (@id, @at, 'wrld_a:1', 'wrld_a', 'A', 0, '')",
                { '@id': id, '@at': at }
            );
        expect(await newestDeviceLocationAt(world.handle.sql, T2)).toBeNull();
        await insert(1, T);
        await insert(2, T2);
        await recordApiRow(world.handle.sql, { id: 2, createdAt: T2, kind: 'apiLocation' });
        expect(await newestDeviceLocationAt(world.handle.sql, T2)).toBe(T);
    });

    it('counts only the rows of lines the server has processed, up to the end of the device’s cursor second', async () => {
        world = await ingestWorld();
        const insert = (id: number, at: string) =>
            world.handle.sql.ExecuteNonQuery(
                'INSERT INTO gamelog_location (id, created_at, location, world_id, world_name, time, group_name) ' +
                    "VALUES (@id, @at, 'wrld_a:1', 'wrld_a', 'A', 0, '')",
                { '@id': id, '@at': at }
            );
        // A log's times carry no zone; the cursor's do.
        await insert(1, '2026-12-10T10:00:01.500');
        await insert(2, '2026-12-10T10:00:02.000');
        expect(await newestDeviceLocationAt(world.handle.sql, null)).toBeNull();
        expect(await newestDeviceLocationAt(world.handle.sql, T)).toBeNull();
        expect(await newestDeviceLocationAt(world.handle.sql, T1)).toBe('2026-12-10T10:00:01.500');
        expect(await newestDeviceLocationAt(world.handle.sql, T2)).toBe('2026-12-10T10:00:02.000');
    });
});
