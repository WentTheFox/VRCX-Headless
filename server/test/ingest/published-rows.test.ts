/**
 * Since the server became the only writer of the game log, clients, the
 * desktop's own included, see a device line's rows only as `row` messages
 * from the commit gate. These run device lines against a database opened
 * with a publisher, as `serve` opens it, and compare what was announced with
 * what was stored.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { trackStatement } from '../../src/db/scopes.ts';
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

/** The announced rows of one set, by their stored ids. */
function publishedIds(set: string): number[] {
    return world.published
        .filter((message) => message.t === 'row' && message.set === set)
        .flatMap((message) => (message.t === 'row' ? message.rows.map((row) => Number(row.rowId)) : []));
}

async function storedIds(table: string): Promise<number[]> {
    return (await world.handle.sql.Execute(`SELECT id FROM ${table} ORDER BY id`)).map((row: unknown[]) =>
        Number(row[0])
    );
}

describe("a device line's rows reach clients", () => {
    // Passing proves each row a line stores is announced once, under its set, and nothing else is.
    it('as one row message per stored row', async () => {
        world = await ingestWorld();
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'event', 'hello')
        ]);
        await vi.waitFor(async () => {
            expect(publishedIds('gamelog.location')).toEqual(await storedIds('gamelog_location'));
            expect(publishedIds('gamelog.joinLeave')).toEqual(await storedIds('gamelog_join_leave'));
            expect(publishedIds('gamelog.event')).toEqual(await storedIds('gamelog_event'));
        });
        expect(await storedIds('gamelog_location')).toHaveLength(1);
        expect(await storedIds('gamelog_join_leave')).toHaveLength(1);
        expect(await storedIds('gamelog_event')).toHaveLength(1);
    });

    // A line that throws before writing stores nothing, so it must announce nothing. The line after it is the
    // barrier: once its row is announced, any row of the line before it would have been too.
    it('as nothing for a line that throws before it writes', async () => {
        world = await ingestWorld();
        world.settings.during = (gameLog) => {
            if (gameLog.event === 'throws') {
                throw new Error('Upstream threw');
            }
        };
        await world.send([line(T, 'event', 'throws'), line(T1, 'event', 'after')]);
        await vi.waitFor(async () => expect(publishedIds('gamelog.event')).toEqual(await storedIds('gamelog_event')));
        expect(await world.handle.sql.Execute('SELECT data FROM gamelog_event')).toEqual([['after']]);
    });

    // A line whose second write fails runs again whole, its first write included. Passing proves a row the failed
    // attempt stored is announced once: a world change stores Player 1's "left" row, then its world join fails once.
    it('once for a row stored by an attempt whose later write failed', async () => {
        world = await ingestWorld();
        const { database } = world.handle;
        // The facade is upstream's one module object, shared by every test's database: the spy is restored after.
        const addLocation = database.addGamelogLocationToDatabase.bind(database);
        let attempts = 0;
        vi.spyOn(database, 'addGamelogLocationToDatabase').mockImplementation(
            (entry: { location: string }, ...rest) => {
                if (entry.location === 'wrld_b:1' && ++attempts === 1) {
                    // As the writer fails a statement: counted against the line, so the whole line is tried again.
                    const failure = Promise.reject(new Error('disk I/O error'));
                    failure.catch(() => {});
                    return trackStatement(failure);
                }
                return addLocation(entry, ...rest);
            }
        );
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'location', 'wrld_b:1', 'World B'),
            line(T3, 'event', 'after')
        ]);
        expect(attempts).toBe(2);
        await vi.waitFor(async () => expect(publishedIds('gamelog.event')).toEqual(await storedIds('gamelog_event')));
        expect(await storedIds('gamelog_join_leave')).toHaveLength(2);
        expect(publishedIds('gamelog.joinLeave')).toEqual(await storedIds('gamelog_join_leave'));
        expect(publishedIds('gamelog.location')).toEqual(await storedIds('gamelog_location'));
    });
});
