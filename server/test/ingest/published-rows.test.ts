/**
 * Since the server became the only writer of the game log, clients, the
 * desktop's own included, see a device line's rows only as `row` messages
 * from the commit gate. These run device lines against a database opened
 * with a publisher, as `serve` opens it, and compare what was announced with
 * what was stored.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ingestWorld, line } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

afterEach(async () => {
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

    // A line whose write failed runs again: its row is announced once, by the attempt that stored it.
    it('once for a line tried again after a failed write', async () => {
        world = await ingestWorld();
        const { sql } = world.handle;
        let attempts = 0;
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
        await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'video-play', 'https://example.invalid/video', 'Player 1'),
            line(T3, 'event', 'after')
        ]);
        expect(attempts).toBe(2);
        await vi.waitFor(async () => expect(publishedIds('gamelog.event')).toEqual(await storedIds('gamelog_event')));
        expect(await storedIds('gamelog_video_play')).toHaveLength(1);
        expect(publishedIds('gamelog.videoPlay')).toEqual(await storedIds('gamelog_video_play'));
    });
});
