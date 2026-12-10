/**
 * The game seat: one device's session at a time, the others told to wait and
 * served in the order they first asked, and "release seat" freeing it, for a
 * desktop session only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDeviceChannel } from '../../src/device/channel.ts';
import { WAIT_PLACE_TIMEOUT_MS, WAIT_QUEUE_PLACES } from '../../src/device/seat.ts';
import { createStateSink } from '../../src/device/sink.ts';
import { batch, hello, logEvent, scratchChannel, signedInServer, stateEvent } from './fixtures.ts';

describe('the seat', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;
    let now: number;

    beforeEach(async () => {
        now = Date.UTC(2026, 11, 10, 12, 0, 0);
        scratch = await scratchChannel({ now: () => now, sessionMinor: '20261210.3' });
    });

    afterEach(async () => {
        await scratch.close();
    });

    /** Says hello and opens the device's session with a game-running state event. */
    async function play(device = hello()) {
        await scratch.channel.hello(device);
        expect((await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]))).body).toEqual({ acked: 1 });
        return device;
    }

    it('goes to the device whose game is running, and is stored with the server version', async () => {
        const first = await play();
        expect(scratch.channel.seat.holder()?.id).toBe(first.deviceId);
        expect((await scratch.channel.hello(first)).body).toMatchObject({ seat: true });
        const restarted = createDeviceChannel(() => scratch.handle.sql, { sessionMinor: '20261210.3' });
        await restarted.registry.load();
        expect(restarted.seat.holder()).toMatchObject({ id: first.deviceId, sessionMinor: '20261210.3' });
    });

    it('tells a second device to wait while the first holds it, acknowledging nothing', async () => {
        await play();
        const second = hello();
        await scratch.channel.hello(second);
        const reply = await scratch.channel.events(
            batch(second, 1, [logEvent(1), stateEvent(2, true, '2026-12-10T12:00:05.000Z')], { gameRunning: true })
        );
        expect(reply.body).toEqual({ acked: 0, wait: true });
        // Its state is read even from a refused batch.
        expect(scratch.channel.registry.get(second.deviceId)).toMatchObject({
            gameRunning: true,
            stateAt: '2026-12-10T12:00:05.000Z',
            lastN: 0,
            nextN: 3
        });
        expect(scratch.channel.seat.waiting().map((place) => place.id)).toEqual([second.deviceId]);
    });

    it('closes the session when the device reports its game stopped', async () => {
        const first = await play();
        await scratch.channel.events(batch(first, 2, [stateEvent(2, false)]));
        expect(scratch.channel.seat.holder()).toBeNull();
    });

    it('serves waiting devices in the order they first asked once no session is open', async () => {
        const first = await play();
        const b = hello({ name: 'B' });
        const c = hello({ name: 'C' });
        await scratch.channel.hello(b);
        await scratch.channel.hello(c);
        expect((await scratch.channel.events(batch(b, 1, [logEvent(1)]))).body).toMatchObject({ wait: true });
        expect((await scratch.channel.events(batch(c, 1, [logEvent(1)]))).body).toMatchObject({ wait: true });

        expect(await scratch.channel.releaseSeat(first.deviceId)).toEqual({ released: true });
        // C asks first after the release, but B asked first.
        expect((await scratch.channel.events(batch(c, 1, [logEvent(1)]))).body).toMatchObject({ wait: true });
        expect((await scratch.channel.events(batch(b, 1, [logEvent(1)]))).body).toEqual({ acked: 1 });
        expect((await scratch.channel.events(batch(c, 1, [logEvent(1)]))).body).toEqual({ acked: 1 });
    });

    it('gives a place to the first eight waiting devices only, and drops one that stopped asking', async () => {
        await play();
        const waiting = [];
        for (let i = 0; i < WAIT_QUEUE_PLACES + 1; i++) {
            const device = hello();
            waiting.push(device);
            await scratch.channel.hello(device);
            expect((await scratch.channel.events(batch(device, 1, []))).body).toMatchObject({ wait: true });
        }
        expect(scratch.channel.seat.waiting()).toHaveLength(WAIT_QUEUE_PLACES);
        now += WAIT_PLACE_TIMEOUT_MS / 2;
        await scratch.channel.events(batch(waiting[1], 1, []));
        now += WAIT_PLACE_TIMEOUT_MS / 2 + 1;
        expect(scratch.channel.seat.waiting().map((place) => place.id)).toEqual([waiting[1].deviceId]);
    });

    it('is freed by release seat, which answers false for a device without it', async () => {
        const first = await play();
        expect(await scratch.channel.releaseSeat(hello().deviceId)).toEqual({ released: false });
        expect(await scratch.channel.releaseSeat(first.deviceId)).toEqual({ released: true });
        expect(scratch.channel.seat.holder()).toBeNull();
        expect(await scratch.channel.releaseSeat(first.deviceId)).toEqual({ released: false });
        const second = await play(hello());
        expect(scratch.channel.seat.holder()?.id).toBe(second.deviceId);
    });
});

describe('two devices admitted together while the seat is free', () => {
    it('gives the seat to one, and makes the other wait with its game-running event unacknowledged', async () => {
        // Holds each device's first event until both have been admitted, so neither has opened a session yet.
        let arrived = 0;
        let bothArrived: () => void;
        const barrier = new Promise<void>((resolve) => {
            bothArrived = resolve;
        });
        let held = true;
        const scratch = await scratchChannel({
            sink: (sessions) => {
                const state = createStateSink(sessions);
                return {
                    async handle(device, event) {
                        if (held) {
                            arrived += 1;
                            if (arrived === 2) {
                                bothArrived();
                            }
                            await barrier;
                        }
                        return state.handle(device, event);
                    }
                };
            }
        });
        try {
            const a = hello({ name: 'A' });
            const b = hello({ name: 'B' });
            await scratch.channel.hello(a);
            await scratch.channel.hello(b);
            const [replyA, replyB] = await Promise.all([
                scratch.channel.events(batch(a, 1, [logEvent(1), stateEvent(2, true)], { gameRunning: true })),
                scratch.channel.events(batch(b, 1, [logEvent(1), stateEvent(2, true)], { gameRunning: true }))
            ]);
            held = false;
            const holder = scratch.channel.seat.holder();
            expect(holder).not.toBeNull();
            const [winner, loser, loserReply] = holder.id === a.deviceId ? [a, b, replyB] : [b, a, replyA];
            expect(holder.id === a.deviceId ? replyA.body : replyB.body).toEqual({ acked: 2 });
            // Stopped before the event that lost the seat, so the device sends it again.
            expect(loserReply.body).toEqual({ acked: 1, wait: true });
            expect(scratch.channel.registry.get(loser.deviceId).lastN).toBe(1);
            expect(scratch.channel.seat.waiting().map((place) => place.id)).toEqual([loser.deviceId]);

            expect(await scratch.channel.releaseSeat(winner.deviceId)).toEqual({ released: true });
            const resent = await scratch.channel.events(batch(loser, 2, [stateEvent(2, true)], { gameRunning: true }));
            expect(resent.body).toEqual({ acked: 2 });
            expect(scratch.channel.seat.holder()?.id).toBe(loser.deviceId);
        } finally {
            await scratch.close();
        }
    });
});

describe('release seat over HTTP', () => {
    let server: Awaited<ReturnType<typeof signedInServer>>;

    beforeEach(async () => {
        server = await signedInServer();
    });

    afterEach(async () => {
        await server.close();
    });

    it('cannot be used by a browser session, and frees the seat for a desktop one', async () => {
        const device = hello();
        await server.post('/api/device/hello', device);
        await server.post('/api/device/events', batch(device, 1, [stateEvent(1, true)]));
        const health = async () =>
            (await (await fetch(`${server.origin}/api/health`, { headers: { Cookie: server.cookie } })).json()).result;
        expect((await health()).seat.holder).toEqual({ id: device.deviceId, name: 'Desk' });

        const asBrowser = await server.post(
            '/api/device/release-seat',
            { deviceId: device.deviceId },
            { Cookie: server.cookie, Origin: server.origin }
        );
        expect(asBrowser.status).toBe(403);
        expect((await health()).seat.holder).not.toBeNull();

        const asDesktop = await server.post('/api/device/release-seat', { deviceId: device.deviceId });
        expect(await asDesktop.json()).toEqual({ released: true });
        expect((await health()).seat.holder).toBeNull();
    });
});
