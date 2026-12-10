/**
 * The registry of desktops: what `hello` answers, the cap on devices, and the
 * cursor a device is given.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDeviceChannel } from '../../src/device/channel.ts';
import { MAX_DEVICES } from '../../src/device/registry.ts';
import { getDevice, putDevice, recordApiRow } from '../../src/device/store.ts';
import { batch, hello, logEvent, scratchChannel } from './fixtures.ts';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

describe('device registry', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;

    beforeEach(async () => {
        scratch = await scratchChannel({ now: () => NOW });
    });

    afterEach(async () => {
        await scratch.close();
    });

    it('answers a new device with lastN 0, nextN 1 and the unseen-device cursor, and stores it', async () => {
        const device = hello({ name: 'Desk', platform: 'linux' });
        const reply = await scratch.channel.hello(device);
        expect(reply).toEqual({
            status: 200,
            body: { seat: false, cursor: new Date(NOW - DAY).toJSON(), lastN: 0, nextN: 1 }
        });
        expect(await getDevice(scratch.handle.sql, device.deviceId)).toMatchObject({
            name: 'Desk',
            platform: 'linux',
            stream: 'stream-1',
            lastContact: NOW,
            lastN: 0,
            nextN: 1
        });
    });

    it('gives nextN at least lastN + 1, and the stored next number when it is higher', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]));
        expect((await scratch.channel.hello(device)).body).toMatchObject({ lastN: 2, nextN: 3 });

        const stored = await getDevice(scratch.handle.sql, device.deviceId);
        await putDevice(scratch.handle.sql, { ...stored, lastN: 9, nextN: 4 });
        const reloaded = createDeviceChannel(() => scratch.handle.sql, { now: () => NOW });
        expect((await reloaded.hello(device)).body).toMatchObject({ lastN: 9, nextN: 10 });
        await putDevice(scratch.handle.sql, { ...stored, lastN: 9, nextN: 40 });
        const again = createDeviceChannel(() => scratch.handle.sql, { now: () => NOW });
        expect((await again.hello(device)).body).toMatchObject({ lastN: 9, nextN: 40 });
    });

    it('starts a new stream from 0 and keeps the stored cursor', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [logEvent(1)]));
        const stored = scratch.channel.registry.get(device.deviceId);
        stored.cursorSecond = '2026-12-10T11:00:00.000Z';
        const reply = await scratch.channel.hello({ ...device, stream: 'stream-2' });
        expect(reply.body).toEqual({ seat: false, cursor: '2026-12-10T11:00:00.000Z', lastN: 0, nextN: 1 });
    });

    it('uses the unseen-device cursor for an unknown stream of a device with no cursor', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        const reply = await scratch.channel.hello({ ...device, stream: 'stream-new' });
        expect(reply.body).toMatchObject({ cursor: new Date(NOW - DAY).toJSON(), lastN: 0 });
    });

    it('tells an unseen device to replay from the newest stored log row, at most 24 hours back', async () => {
        const insert = (table: string, id: number, createdAt: string) =>
            scratch.handle.sql.ExecuteNonQuery(`INSERT INTO ${table} (id, created_at) VALUES (@id, @createdAt)`, {
                '@id': id,
                '@createdAt': createdAt
            });
        const hoursAgo = (hours: number) => new Date(NOW - hours * 60 * 60 * 1000).toJSON();

        // Only rows older than a day: the cursor is 24 hours back.
        await insert('gamelog_location', 1, hoursAgo(30));
        await insert('gamelog_event', 1, hoursAgo(26));
        expect((await scratch.channel.hello(hello())).body).toMatchObject({ cursor: hoursAgo(24) });

        // A row a log wrote within the day: the cursor is that row.
        await insert('gamelog_join_leave', 1, hoursAgo(3));
        await insert('gamelog_video_play', 1, hoursAgo(5));
        expect((await scratch.channel.hello(hello())).body).toMatchObject({ cursor: hoursAgo(3) });

        // A newer world join the server stamped from the API is not a log's row, and does not move it.
        await insert('gamelog_location', 2, hoursAgo(1));
        await recordApiRow(scratch.handle.sql, { id: 2, createdAt: hoursAgo(1), kind: 'apiLocation' });
        expect((await scratch.channel.hello(hello())).body).toMatchObject({ cursor: hoursAgo(3) });
    });

    it('refuses a 17th device and still answers the ones it knows', async () => {
        const known = [];
        for (let i = 0; i < MAX_DEVICES; i++) {
            const device = hello({ name: `Desk ${i}` });
            known.push(device);
            expect((await scratch.channel.hello(device)).status).toBe(200);
        }
        const refused = await scratch.channel.hello(hello({ name: 'One too many' }));
        expect(refused.status).toBe(409);
        expect(scratch.channel.registry.list()).toHaveLength(MAX_DEVICES);
        expect((await scratch.channel.hello(known[0])).status).toBe(200);
    });

    it('reads the stored devices after a restart', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [logEvent(1)]));
        const restarted = createDeviceChannel(() => scratch.handle.sql, { now: () => NOW });
        expect((await restarted.events(batch(device, 2, [logEvent(2)]))).body).toEqual({ acked: 2 });
    });
});
