/**
 * API world joins replaced by the same visit from a desktop's log: a world
 * join the API path wrote inside the log visit's span, widened by the
 * tolerance, is deleted once the visit ends, and clients are told the game
 * log changed; one outside it, or at another location, is kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Scope, runInScope } from '../../src/db/scopes.ts';
import { createDeviceChannel } from '../../src/device/channel.ts';
import { readSessionRows } from '../../src/device/rebuild.ts';
import { getDevice, pruneDeviceTables } from '../../src/device/store.ts';
import {
    apiRowToleranceMs,
    DEFAULT_API_ROW_TOLERANCE_SECONDS,
    removeApiJoinsInVisit
} from '../../src/ingest/api-row-cleanup.ts';
import { createDeviceIngest, type DeviceIngest } from '../../src/ingest/device-ingest.ts';
import { batch, stateEvent } from '../device/fixtures.ts';
import { ingestWorld, line, replayed } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
    await world?.close();
    world = null;
});

const START = Date.parse('2026-12-10T10:00:00.000Z');
const at = (ms: number) => new Date(START + ms).toJSON();
const SECOND = 1000;
const MINUTE = 60 * SECOND;

async function setUp() {
    const gamelogChanged = vi.fn();
    world = await ingestWorld({ gamelogChanged, apiRowToleranceMs: 60 * SECOND });
    world.handle.dbVars.userId = 'usr_self';
    return { world, gamelogChanged };
}

/** A world join the API path writes, as the server's own work outside any device line: recorded as the API's. */
async function apiJoin(location: string, createdAt: string): Promise<number> {
    const row = await world.handle.database.addGamelogLocationToDatabase({
        created_at: createdAt,
        type: 'Location',
        location,
        worldId: location.split(':')[0],
        worldName: 'World',
        time: 0,
        groupName: ''
    });
    return row.rowId;
}

const locations = async () =>
    (await world.handle.sql.Execute('SELECT created_at, location FROM gamelog_location ORDER BY created_at')).map(
        ([createdAt, location]) => `${createdAt} ${location}`
    );

const apiRecords = async () =>
    (await world.handle.sql.Execute("SELECT id FROM device_api_location WHERE kind = 'apiLocation' ORDER BY id")).map(
        ([id]) => id
    );

describe('API world joins replaced by the log', () => {
    it('deletes an API join inside the visit once it ends, and tells clients the game log changed', async () => {
        const { gamelogChanged } = await setUp();
        // The server saw the join a few seconds after the game logged it.
        const apiId = await apiJoin('wrld_a:1', at(5 * SECOND));
        await world.send([line(at(0), 'location', 'wrld_a:1', 'World A')]);

        // The visit has not ended: the match waits.
        expect(await apiRecords()).toEqual([apiId]);
        expect(gamelogChanged).not.toHaveBeenCalled();

        await world.send([line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')]);
        expect(await locations()).toEqual([`${at(0)} wrld_a:1`, `${at(10 * MINUTE)} wrld_b:2`]);
        expect(await apiRecords()).toEqual([]);
        expect(gamelogChanged).toHaveBeenCalledTimes(1);
    });

    // A world join that throws before its row is stored is a dead letter: the log has no row for the visit, so the
    // visit it would have opened must not delete the API's. Passing proves the API's row survives the visit's end.
    it('keeps the API join of a visit whose world join threw before it was stored', async () => {
        await setUp();
        const apiId = await apiJoin('wrld_a:1', at(5 * SECOND));
        const { database } = world.handle;
        const addLocation = database.addGamelogLocationToDatabase;
        database.addGamelogLocationToDatabase = function (entry: { location: string }, ...rest: unknown[]) {
            if (entry.location === 'wrld_a:1') {
                throw new Error('Upstream threw before storing the world join');
            }
            return addLocation.call(this, entry, ...rest);
        };
        try {
            await world.send([line(at(0), 'location', 'wrld_a:1', 'World A')]);
        } finally {
            // The facade is upstream's one module object, shared by every test's database.
            database.addGamelogLocationToDatabase = addLocation;
        }
        await world.send([line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')]);
        expect(await locations()).toEqual([`${at(5 * SECOND)} wrld_a:1`, `${at(10 * MINUTE)} wrld_b:2`]);
        expect(await apiRecords()).toEqual([apiId]);
    });

    it('keeps a Quest visit to the same instance after the PC visit ended', async () => {
        const { gamelogChanged } = await setUp();
        await world.send([
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')
        ]);
        // Five minutes after the PC left, the account joins the same instance on Quest.
        await apiJoin('wrld_a:1', at(15 * MINUTE));
        await world.send([line(at(30 * MINUTE), 'location', 'wrld_c:3', 'World C')]);
        expect(await locations()).toContain(`${at(15 * MINUTE)} wrld_a:1`);
        expect(await apiRecords()).toHaveLength(1);
        expect(gamelogChanged).not.toHaveBeenCalled();
    });

    it('removes an API join stamped before the log row because the device clock is ahead', async () => {
        await setUp();
        await apiJoin('wrld_a:1', at(-30 * SECOND));
        await world.send([
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')
        ]);
        expect(await locations()).toEqual([`${at(0)} wrld_a:1`, `${at(10 * MINUTE)} wrld_b:2`]);
    });

    it('keeps an API join that matches no log visit: another location, or outside the tolerance', async () => {
        const { gamelogChanged } = await setUp();
        await apiJoin('wrld_quest:9', at(MINUTE));
        await apiJoin('wrld_a:1', at(-2 * MINUTE));
        await world.send([
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')
        ]);
        expect(await apiRecords()).toHaveLength(2);
        expect(await locations()).toHaveLength(4);
        expect(gamelogChanged).not.toHaveBeenCalled();
    });

    it('ends the visit at a replayed quit, and at the game reported stopped', async () => {
        await setUp();
        await apiJoin('wrld_a:1', at(2 * SECOND));
        await world.send([replayed(at(0), 'location', 'wrld_a:1', 'World A'), replayed(at(MINUTE), 'vrc-quit')]);
        expect(await apiRecords()).toEqual([]);

        await apiJoin('wrld_b:2', at(20 * MINUTE + 2 * SECOND));
        await world.send([line(at(20 * MINUTE), 'location', 'wrld_b:2', 'World B')]);
        expect(await apiRecords()).toHaveLength(1);
        await world.send([stateEvent(0, false, at(40 * MINUTE))]);
        expect(await apiRecords()).toEqual([]);
        expect(await locations()).toEqual([`${at(0)} wrld_a:1`, `${at(20 * MINUTE)} wrld_b:2`]);
    });

    it('ends a session’s visit when the session closes', async () => {
        await setUp();
        // The game was started before the desktop client: the API path wrote the join.
        await apiJoin('wrld_a:1', at(3 * SECOND));
        await world.send([stateEvent(0, true, at(-MINUTE)), line(at(0), 'location', 'wrld_a:1', 'World A')]);
        expect(world.game.gameStore.isGameRunning).toBe(true);
        expect(await apiRecords()).toHaveLength(1);
        await world.send([stateEvent(0, false, at(20 * MINUTE))]);
        expect(world.game.gameStore.isGameRunning).toBe(false);
        expect(await apiRecords()).toEqual([]);
        expect(await locations()).toEqual([`${at(0)} wrld_a:1`]);
    });

    // A visit open when the server restarts is ended by the line after the restart. Passing proves the visit is
    // read back from the device's stored record, not kept only in memory, so its API join does not stay for good.
    it('ends a visit left open by a restart, and deletes its API join', async () => {
        const { gamelogChanged } = await setUp();
        await apiJoin('wrld_a:1', at(5 * SECOND));
        await world.send([line(at(0), 'location', 'wrld_a:1', 'World A')]);
        const stored = await getDevice(world.handle.sql, world.device.deviceId);
        expect(stored.replayContext.visit).toEqual({ location: 'wrld_a:1', from: at(0) });

        // The server restarts; the desktop says hello on the same stream and goes on.
        const channel = createDeviceChannel(() => world.handle.sql, {
            sink: (sessions) =>
                createDeviceIngest({
                    sessions,
                    sql: () => world.handle.sql,
                    upstream: world.upstream,
                    gamelogChanged,
                    apiRowToleranceMs: 60 * SECOND
                })
        });
        await channel.hello(world.device);
        const reply = await channel.events(
            batch(world.device, 2, [{ ...line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B'), n: 2 }])
        );
        expect(reply.body).toEqual({ acked: 2 });
        expect(await apiRecords()).toEqual([]);
        expect(await locations()).toEqual([`${at(0)} wrld_a:1`, `${at(10 * MINUTE)} wrld_b:2`]);
        expect(gamelogChanged).toHaveBeenCalledTimes(1);
    });

    // The tolerance widens the span on both sides. Passing proves the end side: a join within it after the visit
    // ended is the visit's, and one past it is a visit of its own.
    it('deletes an API join within the tolerance after the visit ended, and keeps one past it', async () => {
        await setUp();
        await apiJoin('wrld_a:1', at(10 * MINUTE + 30 * SECOND));
        await apiJoin('wrld_a:1', at(10 * MINUTE + 2 * MINUTE));
        await world.send([
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')
        ]);
        expect(await locations()).toEqual([
            `${at(0)} wrld_a:1`,
            `${at(10 * MINUTE)} wrld_b:2`,
            `${at(12 * MINUTE)} wrld_a:1`
        ]);
    });

    // A device clock set back mid-visit leaves the visit's end before its start. Passing proves the span is still the
    // two times, so the API join between them is found.
    it('deletes an API join in a visit whose end is before its start', async () => {
        await setUp();
        await apiJoin('wrld_a:1', at(5 * MINUTE));
        const removed = await runInScope(new Scope('interactive'), () =>
            removeApiJoinsInVisit(
                world.handle.sql,
                { location: 'wrld_a:1', from: at(10 * MINUTE) },
                at(0),
                60_000,
                'usr_self'
            )
        );
        expect(removed).toEqual({ rows: 1, records: 1 });
        expect(await apiRecords()).toEqual([]);
    });
});

describe('the recorded API world joins', () => {
    it('are kept while their row exists, so a rebuild never starts a visit at an old one', async () => {
        await setUp();
        const old = Date.now() - 30 * 60 * MINUTE;
        await world.send([line(new Date(old - MINUTE).toJSON(), 'location', 'wrld_log:1', 'Log')]);
        const apiId = await apiJoin('wrld_api:2', new Date(old).toJSON());
        // Every device's cursor is past it, and it is days old.
        const cursor = new Date(old + MINUTE).toJSON();
        await pruneDeviceTables(world.handle.sql, Date.now() + 7 * 24 * 60 * MINUTE);
        expect(await apiRecords()).toEqual([apiId]);
        const rows = await readSessionRows(world.handle.sql, cursor);
        expect(rows.location?.location).toBe('wrld_log:1');
    });

    it('are deleted with their rows in one transaction', async () => {
        await setUp();
        const apiId = await apiJoin('wrld_a:1', at(5 * SECOND));
        const sql = world.handle.sql;
        const failing = {
            ...sql,
            Execute: (text: string, args?: any) => sql.Execute(text, args),
            ExecuteJson: (text: string, args?: any) => sql.ExecuteJson(text, args),
            ExecuteInsert: (text: string, args?: any) => sql.ExecuteInsert(text, args),
            ExecuteNonQuery: (text: string, args?: any) =>
                text.startsWith('DELETE FROM device_api_location')
                    ? Promise.reject(new Error('disk I/O error'))
                    : sql.ExecuteNonQuery(text, args)
        };
        await expect(
            runInScope(new Scope('interactive'), () =>
                removeApiJoinsInVisit(failing, { location: 'wrld_a:1', from: at(0) }, at(MINUTE), 60_000, 'usr_self')
            )
        ).rejects.toThrow('disk I/O error');
        // Neither delete is stored: the row is still there, and still recorded as the API's.
        expect(await locations()).toEqual([`${at(5 * SECOND)} wrld_a:1`]);
        expect(await apiRecords()).toEqual([apiId]);
    });

    it('replace only the signed-in account’s world joins', async () => {
        const { gamelogChanged } = await setUp();
        world.handle.dbVars.userId = 'usr_other';
        await apiJoin('wrld_a:1', at(5 * SECOND));
        world.handle.dbVars.userId = 'usr_self';
        await world.send([
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(10 * MINUTE), 'location', 'wrld_b:2', 'World B')
        ]);
        expect(await apiRecords()).toHaveLength(1);
        expect(gamelogChanged).not.toHaveBeenCalled();
    });
});

describe('a visit across a restart', () => {
    it('stays ended once a quit ended it, though the instance is rebuilt', async () => {
        await setUp();
        await world.send([
            stateEvent(0, true, at(-MINUTE)),
            line(at(0), 'location', 'wrld_a:1', 'World A'),
            line(at(MINUTE), 'vrc-quit')
        ]);
        expect(world.channel.registry.get(world.device.deviceId).replayContext.visit).toBeNull();

        // The server restarts with the session still open.
        world.game.gameStore.setIsGameRunning(false);
        let ingest: DeviceIngest = null;
        const channel = createDeviceChannel(() => world.handle.sql, {
            sink: (sessions) => {
                ingest = createDeviceIngest({ sessions, sql: () => world.handle.sql, upstream: world.upstream });
                return ingest;
            }
        });
        const device = await ingest.restoreAtBoot(channel.registry);
        await channel.inTurn(device.id, () => ingest.rebuildSession(device));
        expect(world.locationStore.lastLocation.location).toBe('wrld_a:1');
        expect(device.replayContext.visit).toBeNull();
    });
});

describe('the tolerance setting', () => {
    it('reads seconds, and falls back to the default for a value that is not a number of seconds', () => {
        expect(apiRowToleranceMs({})).toBe(DEFAULT_API_ROW_TOLERANCE_SECONDS * 1000);
        expect(apiRowToleranceMs({ VRCX_API_ROW_TOLERANCE_SECONDS: '90' })).toBe(90_000);
        expect(apiRowToleranceMs({ VRCX_API_ROW_TOLERANCE_SECONDS: '0' })).toBe(0);
        expect(apiRowToleranceMs({ VRCX_API_ROW_TOLERANCE_SECONDS: '-5' })).toBe(60_000);
        expect(apiRowToleranceMs({ VRCX_API_ROW_TOLERANCE_SECONDS: 'soon' })).toBe(60_000);
    });
});
