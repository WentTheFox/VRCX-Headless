/**
 * A device's game session: Idle, Running and Detached, the events that move
 * it between them, the keep-alive backstop, and a stored session that another
 * server version wrote.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { DETACH_AFTER_MS } from '../../src/device/session.ts';
import { batch, hello, logEvent, scratchChannel, stateChannel, stateEvent } from './fixtures.ts';

const MINOR = '20261210.3';

/** The `state` event a reader sends after each successful hello. */
function initialState(n: number, gameRunning: boolean): DeviceEventType {
    return { kind: 'state', n, at: '2026-12-10T10:00:00.000Z', initial: true, gameRunning, steamVRRunning: false };
}

describe('device session', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;
    let now: number;

    beforeEach(async () => {
        now = Date.UTC(2026, 11, 10, 12, 0, 0);
        scratch = await scratchChannel({ now: () => now, sessionMinor: MINOR });
    });

    afterEach(async () => {
        await scratch.close();
    });

    const stateOf = (deviceId: string) => scratch.channel.sessions.stateOf(scratch.channel.registry.get(deviceId));

    async function connect(fields = {}) {
        const device = hello(fields);
        await scratch.channel.hello(device);
        return device;
    }

    it('opens on an initial event reporting the game running', async () => {
        const device = await connect();
        expect(stateOf(device.deviceId)).toBe('idle');
        await scratch.channel.events(batch(device, 1, [initialState(1, true)]));
        expect(stateOf(device.deviceId)).toBe('running');
    });

    it('opens on a game start, and closes when the game stops', async () => {
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        expect(stateOf(device.deviceId)).toBe('running');
        await scratch.channel.events(batch(device, 2, [stateEvent(2, false)]));
        expect(stateOf(device.deviceId)).toBe('idle');
    });

    it('gives the seat up when the game fails to start, so the resent event opens it', async () => {
        let failures = 1;
        let opened = 0;
        scratch.channel.sessions.useGame({
            async opened() {
                opened++;
                if (failures-- > 0) {
                    throw new Error('seed query failed');
                }
            },
            async closed() {},
            async attached() {}
        });
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)])).catch(() => {});
        expect(stateOf(device.deviceId)).toBe('idle');
        expect(scratch.channel.seat.holder()).toBeNull();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        expect(opened).toBe(2);
        expect(stateOf(device.deviceId)).toBe('running');
    });

    it('holds the seat until the game has stopped, and keeps the session when stopping it fails', async () => {
        const stopping = Promise.withResolvers<void>();
        scratch.channel.sessions.useGame({
            async opened() {},
            closed: () => stopping.promise,
            async attached() {}
        });
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        const stopped = scratch.channel.events(batch(device, 2, [stateEvent(2, false)])).catch(() => {});
        // Another desktop starting its game while the close runs must not take the seat from under it.
        const other = await connect();
        expect((await scratch.channel.events(batch(other, 1, [stateEvent(1, true)]))).body).toMatchObject({
            wait: true
        });
        expect(scratch.channel.seat.holder()?.id).toBe(device.deviceId);
        stopping.reject(new Error('could not store the session'));
        await stopped;
        // Still open, so the stop can be tried again.
        expect(scratch.channel.seat.holder()?.id).toBe(device.deviceId);
    });

    it('detaches after a minute without contact, and runs again at the next event', async () => {
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        now += DETACH_AFTER_MS - 1;
        expect(stateOf(device.deviceId)).toBe('running');
        now += 1;
        expect(stateOf(device.deviceId)).toBe('detached');
        await scratch.channel.events(batch(device, 2, [logEvent(2)], { gameRunning: true }));
        expect(stateOf(device.deviceId)).toBe('running');
    });

    it('goes from detached to idle when the device reports the game stopped', async () => {
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        now += DETACH_AFTER_MS;
        expect(stateOf(device.deviceId)).toBe('detached');
        await scratch.channel.events(batch(device, 2, [initialState(2, false)]));
        expect(stateOf(device.deviceId)).toBe('idle');
    });

    it('goes from detached to idle when a close rule fires', async () => {
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        now += DETACH_AFTER_MS;
        expect(await scratch.channel.closeSession(device.deviceId, { why: 'test', at: new Date(now).toJSON() })).toBe(
            true
        );
        expect(stateOf(device.deviceId)).toBe('idle');
        expect(scratch.channel.seat.holder()).toBeNull();
    });

    it('keeps an open session when the device says hello again with the game running', async () => {
        const device = await connect();
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
        now += DETACH_AFTER_MS;
        await scratch.channel.hello({ ...device, gameRunning: true });
        expect(stateOf(device.deviceId)).toBe('running');
        await scratch.channel.events(batch(device, 2, [initialState(2, true)]));
        expect(stateOf(device.deviceId)).toBe('running');
    });

    describe('the keep-alive backstop', () => {
        it('does not open at a hello, nor at a batch with events, but at the keep-alive', async () => {
            const device = await connect({ gameRunning: true });
            expect(stateOf(device.deviceId)).toBe('idle');
            await scratch.channel.events(batch(device, 1, [logEvent(1)], { gameRunning: true }));
            expect(stateOf(device.deviceId)).toBe('idle');
            await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
            expect(stateOf(device.deviceId)).toBe('running');
        });

        it('does not open when the hello reported the game stopped', async () => {
            const device = await connect({ gameRunning: false });
            await scratch.channel.events(batch(device, 1, [], { gameRunning: true }));
            expect(stateOf(device.deviceId)).toBe('idle');
        });

        it('does not open while another device holds the seat', async () => {
            const first = await connect();
            await scratch.channel.events(batch(first, 1, [stateEvent(1, true)]));
            const second = await connect({ gameRunning: true });
            expect((await scratch.channel.events(batch(second, 1, [], { gameRunning: true }))).body).toEqual({
                acked: 0,
                wait: true
            });
            expect(stateOf(second.deviceId)).toBe('idle');
        });
    });

    describe('at boot', () => {
        it('restores a session stored by the same server version', async () => {
            const device = await connect();
            await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
            const restarted = stateChannel(() => scratch.handle.sql, { sessionMinor: MINOR });
            await restarted.registry.load();
            expect(restarted.seat.holder()?.id).toBe(device.deviceId);
        });

        it('ignores a session stored by another server version', async () => {
            const device = await connect();
            await scratch.channel.events(batch(device, 1, [stateEvent(1, true)]));
            const restarted = stateChannel(() => scratch.handle.sql, { sessionMinor: '20261210.4' });
            await restarted.registry.load();
            expect(restarted.seat.holder()).toBeNull();
            expect(restarted.registry.get(device.deviceId)).toMatchObject({ sessionOpen: false });
        });
    });
});
