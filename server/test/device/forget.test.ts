/**
 * Forgetting a device: the seat holder's session is closed first, an unknown
 * device answers false, and a forgotten device comes back as an unseen one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getDevice } from '../../src/device/store.ts';
import { batch, hello, logEvent, scratchChannel, stateEvent } from './fixtures.ts';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

describe('forget device', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;

    beforeEach(async () => {
        scratch = await scratchChannel({ now: () => NOW });
    });

    afterEach(async () => {
        await scratch.close();
    });

    it('closes the seat holder session first and frees the seat', async () => {
        const holder = hello();
        await scratch.channel.hello(holder);
        await scratch.channel.events(batch(holder, 1, [stateEvent(1, true)]));
        const other = hello();
        await scratch.channel.hello(other);
        expect((await scratch.channel.events(batch(other, 1, [logEvent(1)]))).body).toMatchObject({ wait: true });

        expect(await scratch.channel.forget(holder.deviceId)).toEqual({ forgotten: true });
        expect(scratch.channel.seat.holder()).toBeNull();
        expect(await getDevice(scratch.handle.sql, holder.deviceId)).toBeNull();
        expect((await scratch.channel.events(batch(other, 1, [logEvent(1)]))).body).toEqual({ acked: 1 });
    });

    it('takes a waiting device out of the queue', async () => {
        const holder = hello();
        await scratch.channel.hello(holder);
        await scratch.channel.events(batch(holder, 1, [stateEvent(1, true)]));
        const waiting = hello();
        await scratch.channel.hello(waiting);
        await scratch.channel.events(batch(waiting, 1, []));
        expect(await scratch.channel.forget(waiting.deviceId)).toEqual({ forgotten: true });
        expect(scratch.channel.seat.waiting()).toEqual([]);
        expect(scratch.channel.seat.holder()?.id).toBe(holder.deviceId);
    });

    it('answers forgotten: false for a device it does not know', async () => {
        expect(await scratch.channel.forget(hello().deviceId)).toEqual({ forgotten: false });
    });

    it('greets a forgotten device again as an unseen one', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]));
        scratch.channel.registry.get(device.deviceId).cursorSecond = '2026-12-10T11:59:00.000Z';
        await scratch.channel.forget(device.deviceId);
        const reply = await scratch.channel.hello(device);
        expect(reply.body).toEqual({
            seat: false,
            cursor: new Date(NOW - 24 * 60 * 60 * 1000).toJSON(),
            lastN: 0,
            nextN: 1
        });
        expect((await scratch.channel.events(batch(device, 3, [logEvent(3)]))).body).toEqual({ restart: true });
    });
});
