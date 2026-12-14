/**
 * The time the server's Current Instance snapshot is stamped with: the time
 * of the device event it last ran as its own game, a line's or a state
 * change's, not the server's clock when the event arrived.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { eventNow, resetEventTime } from '../../src/ingest/event-clock.ts';
import { stateEvent } from '../device/fixtures.ts';
import { ingestWorld, line, replayed } from './fixtures.ts';

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const T3 = '2026-12-10T10:00:03.000Z';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

beforeEach(() => resetEventTime());

afterEach(async () => {
    await world?.close();
    world = null;
    resetEventTime();
});

const state = (gameRunning: boolean, at: string) => {
    const { n: _n, ...event } = stateEvent(0, gameRunning, at);
    return event;
};

describe('the device event clock', () => {
    it('follows the lines and state changes of an open session', async () => {
        world = await ingestWorld();
        await world.send([state(true, T)]);
        expect(eventNow()).toBe(Date.parse(T));
        await world.send([line(T1, 'location', 'wrld_a:1', 'World A'), line(T2, 'event', 'a line')]);
        expect(eventNow()).toBe(Date.parse(T2));
        await world.send([state(false, T3)]);
        expect(eventNow()).toBe(Date.parse(T3));
    });

    it('is not moved by lines run in a replay context', async () => {
        world = await ingestWorld();
        await world.send([replayed(T1, 'location', 'wrld_a:1', 'World A')]);
        expect(eventNow()).not.toBe(Date.parse(T1));
    });
});
