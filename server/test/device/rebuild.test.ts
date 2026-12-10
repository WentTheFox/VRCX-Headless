/**
 * The rebuild of a session's instance from the stored rows: every row since
 * the newest location a device's log wrote, however many, none the API path
 * stamped, none past the device's cursor; and upstream's own loader gets no
 * rows when the server calls it.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { contextFromRows, contextFromSaved, readSessionRows, type PlayerResolver } from '../../src/device/rebuild.ts';
import { installServerPlayerListGuard } from '../../src/device/server-player-list.ts';
import { recordApiRow } from '../../src/device/store.ts';
import { runAsRpcClient } from '../../src/rpc-caller.ts';
import { workerDatabase } from '../ingest/fixtures.ts';

let db: Awaited<ReturnType<typeof workerDatabase>> | null = null;

afterEach(async () => {
    await db?.close();
    db = null;
});

const START = Date.UTC(2026, 11, 10, 8, 0, 0);
const at = (ms: number) => new Date(START + ms).toJSON();
const NEVER = { isFriend: () => false, userIdByName: () => '' };

/** Reads the rows up to `cursor` and rebuilds the instance from them, as a session's rebuild does. */
async function rebuildContext(cursor: string | null, resolver: PlayerResolver, file: string | null = null) {
    return contextFromRows(await readSessionRows(db.handle.sql, cursor), resolver, file);
}

async function addLocation(createdAt: string, location: string) {
    await db.handle.sql.ExecuteNonQuery(
        'INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) ' +
            "VALUES (@at, @location, 'wrld', 'World', 0, '')",
        { '@at': createdAt, '@location': location }
    );
    return (await db.handle.sql.Execute('SELECT MAX(id) FROM gamelog_location'))[0][0] as number;
}

async function addJoinLeave(createdAt: string, type: string, name: string, userId: string, location = 'wrld_a:1') {
    await db.handle.sql.ExecuteNonQuery(
        'INSERT INTO gamelog_join_leave (created_at, type, display_name, location, user_id, time) ' +
            'VALUES (@at, @type, @name, @location, @userId, 0)',
        { '@at': createdAt, '@type': type, '@name': name, '@location': location, '@userId': userId }
    );
}

describe('rebuilding a session’s instance', () => {
    // 600 rows, each its own durable write through the worker, take seconds on a loaded machine: a longer timeout.
    it('reads every row since the location, past upstream’s 500-row window', async () => {
        db = await workerDatabase();
        await addLocation(at(0), 'wrld_a:1');
        for (const n of [1, 2, 3]) {
            await addJoinLeave(at(n * 100), 'OnPlayerJoined', `Stayer ${n}`, `usr_stayer_${n}`);
        }
        for (let i = 0; i < 300; i++) {
            await addJoinLeave(at(1_000 + i * 10_000), 'OnPlayerJoined', `Passer ${i}`, `usr_passer_${i}`);
            await addJoinLeave(at(6_000 + i * 10_000), 'OnPlayerLeft', `Passer ${i}`, `usr_passer_${i}`);
        }
        const rows = await readSessionRows(db.handle.sql, at(4_000_000));
        expect(rows.joinLeave).toHaveLength(603);
        const context = contextFromRows(rows, { isFriend: (id) => id === 'usr_stayer_2', userIdByName: () => '' });
        expect(context.players.map((player: any) => player.userId)).toEqual([
            'usr_stayer_1',
            'usr_stayer_2',
            'usr_stayer_3'
        ]);
        expect(context).toMatchObject({ location: 'wrld_a:1', date: START, friends: ['usr_stayer_2'] });
    }, 30_000);

    it('skips the world joins the API path stamped, and the rows of other locations', async () => {
        db = await workerDatabase();
        await addLocation(at(0), 'wrld_a:1');
        await addJoinLeave(at(1_000), 'OnPlayerJoined', 'Player 1', 'usr_1');
        const apiId = await addLocation(at(2_000), 'wrld_api:1');
        await recordApiRow(db.handle.sql, { id: apiId, createdAt: at(2_000), kind: 'apiLocation' });
        await addJoinLeave(at(3_000), 'OnPlayerJoined', 'Player 2', 'usr_2', 'wrld_other:1');
        const context = await rebuildContext(at(10_000), NEVER);
        expect(context.location).toBe('wrld_a:1');
        expect(context.players.map((player: any) => player.userId)).toEqual(['usr_1']);
    });

    it('takes no row past the device’s cursor, and nothing with no cursor', async () => {
        db = await workerDatabase();
        await addLocation(at(0), 'wrld_a:1');
        await addJoinLeave(at(1_000), 'OnPlayerJoined', 'Player 1', 'usr_1');
        await addJoinLeave(at(5_000), 'OnPlayerJoined', 'Player 2', 'usr_2');
        await addLocation(at(9_000), 'wrld_b:1');
        expect(await rebuildContext(null, NEVER)).toBeNull();
        const context = await rebuildContext(at(1_000), NEVER);
        expect(context.location).toBe('wrld_a:1');
        expect(context.players.map((player: any) => player.userId)).toEqual(['usr_1']);
    });

    // The cursor names a second; a row stamped within it, after the second's start, is a processed line's.
    it('takes a row stamped within the cursor’s second, and none after it', async () => {
        db = await workerDatabase();
        await addLocation(at(1_500), 'wrld_a:1');
        await addLocation(at(2_000), 'wrld_b:1');
        expect((await readSessionRows(db.handle.sql, at(0))).location).toBeNull();
        expect((await readSessionRows(db.handle.sql, at(1_000))).location?.createdAt).toBe(at(1_500));
        expect((await readSessionRows(db.handle.sql, at(2_000))).location?.createdAt).toBe(at(2_000));
    });

    it('finds a player’s id by display name when the row has none', async () => {
        db = await workerDatabase();
        await addLocation(at(0), 'wrld_a:1');
        await addJoinLeave(at(1_000), 'OnPlayerJoined', 'Player 1', '');
        const context = await rebuildContext(at(1_000), {
            isFriend: () => false,
            userIdByName: (name) => (name === 'Player 1' ? 'usr_1' : '')
        });
        expect(context.players).toMatchObject([{ userId: 'usr_1', displayName: 'Player 1', joinTime: START + 1_000 }]);
    });

    it('fills a replay context, the file kept, without touching any store', async () => {
        db = await workerDatabase();
        await addLocation(at(0), 'wrld_a:1');
        await addJoinLeave(at(1_000), 'OnPlayerJoined', 'Player 1', 'usr_1');
        const context = await rebuildContext(at(1_000), NEVER, 'output_log.txt');
        expect(context).toEqual({
            location: 'wrld_a:1',
            name: 'World',
            date: START,
            file: 'output_log.txt',
            players: [{ displayName: 'Player 1', userId: 'usr_1', joinTime: START + 1_000, lastAvatar: '' }],
            friends: [],
            visit: { location: 'wrld_a:1', from: at(0) }
        });
    });
});

// A session the server was following takes the player list saved with its cursor, which the rows cannot always give
// (a second "left" row of one player in one second is not stored). Passing proves the saved list is taken with friends
// read again, and that a context with no instance, or one saved before contexts held a visit, leaves it to the rows.
describe('rebuilding from a saved context', () => {
    const saved = {
        location: 'wrld_a:1',
        name: 'World A',
        date: START,
        file: 'old.txt',
        players: [{ displayName: 'Player 1', userId: 'usr_1', joinTime: START + 1_000, lastAvatar: 'avtr_1' }],
        friends: [],
        visit: { location: 'wrld_a:1', from: at(0) }
    };

    it('takes its player list, marking friends as the server knows them now', () => {
        expect(
            contextFromSaved(saved, { isFriend: (id) => id === 'usr_1', userIdByName: () => '' }, 'new.txt')
        ).toEqual({ ...saved, file: 'new.txt', friends: ['usr_1'] });
    });

    it('serves no context without an instance, a visit or a player list', () => {
        expect(contextFromSaved(null, NEVER)).toBeNull();
        expect(contextFromSaved({ ...saved, location: '' }, NEVER)).toBeNull();
        expect(contextFromSaved({ ...saved, visit: undefined }, NEVER)).toBeNull();
        expect(contextFromSaved({ ...saved, players: undefined }, NEVER)).toBeNull();
    });
});

describe('upstream’s player-list loader on the server', () => {
    it('gets no rows for the server’s own call, and upstream’s answer for a client’s', async () => {
        const database = { getGamelogDatabase: async () => [{ type: 'Location' }] };
        installServerPlayerListGuard(database);
        expect(await database.getGamelogDatabase()).toEqual([]);
        expect(await runAsRpcClient('desktop-1', () => database.getGamelogDatabase())).toEqual([{ type: 'Location' }]);
    });
});
