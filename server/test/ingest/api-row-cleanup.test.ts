/**
 * API world joins replaced by the same visit from a desktop's log: a world
 * join the API path wrote inside the log visit's span, widened by the
 * tolerance, is deleted once the visit ends, and clients are told the game
 * log changed; one outside it, or at another location, is kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiRowToleranceMs, DEFAULT_API_ROW_TOLERANCE_SECONDS } from '../../src/ingest/api-row-cleanup.ts';
import { getDevice, pruneDeviceTables, putDevice } from '../../src/device/store.ts';
import { stateEvent } from '../device/fixtures.ts';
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

    it('keeps the open visit with the stored context, so a restart can still end it', async () => {
        await setUp();
        await world.send([line(at(0), 'location', 'wrld_a:1', 'World A')]);
        const stored = await getDevice(world.handle.sql, world.device.deviceId);
        expect(stored.replayContext.visit).toEqual({ location: 'wrld_a:1', from: at(0) });
    });
});

describe('the recorded API world joins', () => {
    it('stop being kept for a device once it is forgotten', async () => {
        await setUp();
        const now = Date.now();
        const old = new Date(now - 30 * 60 * MINUTE).toJSON();
        const apiId = await apiJoin('wrld_a:1', old);
        // A device whose replay could still reach the row keeps it.
        await putDevice(world.handle.sql, {
            id: 'dev-behind',
            name: null,
            platform: null,
            lastContact: null,
            stream: null,
            lastN: 0,
            nextN: 1,
            cursorSecond: new Date(now - 40 * 60 * MINUTE).toJSON(),
            cursorPositions: null,
            cursorHashes: null,
            replayContext: null,
            sessionOpen: false,
            sessionMinor: null,
            sessionStartedAt: null
        });
        await pruneDeviceTables(world.handle.sql, now);
        expect(await apiRecords()).toEqual([apiId]);

        await world.channel.forget('dev-behind');
        expect(await apiRecords()).toEqual([]);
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
