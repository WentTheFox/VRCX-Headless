/**
 * `server/src/shims/clock.ts`, the server's override of
 * `src/shared/utils/clock.js`: an open self activity session counts as online
 * only up to the last time a desktop was in touch, read from the device
 * registry. See that shim's doc comment for the bug this fixes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeviceEntry } from '../src/device/registry.ts';
import { now, useDeviceHorizon } from '../src/shims/clock.ts';

const T0 = Date.parse('2026-12-10T12:00:00Z');

function device(id: string, fields: Partial<DeviceEntry> = {}): DeviceEntry {
    return { id, sessionOpen: false, lastContact: null, ...fields } as DeviceEntry;
}

/** A registry of `devices`, where a session is in touch while `attached` says so. */
function horizonOf(devices: DeviceEntry[], attached: (device: DeviceEntry) => boolean = () => false) {
    useDeviceHorizon({ registry: { list: () => devices }, attached });
}

describe('server clock shim', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
    });

    afterEach(() => {
        useDeviceHorizon(null);
        vi.useRealTimers();
    });

    it('advances with the wall clock while the seat holder is in touch', () => {
        horizonOf([device('a', { sessionOpen: true, lastContact: T0 })], () => true);
        const t0 = now();
        vi.advanceTimersByTime(30_000);
        expect(now()).toBe(t0 + 30_000);
    });

    it("stops at the seat holder's last contact once it goes quiet", () => {
        const holder = device('a', { sessionOpen: true, lastContact: T0 + 2_000 });
        let inTouch = true;
        horizonOf([holder, device('b', { lastContact: T0 + 60_000 })], () => inTouch);
        vi.advanceTimersByTime(2_000);
        inTouch = false;
        vi.advanceTimersByTime(24 * 60 * 60 * 1000);
        expect(now()).toBe(T0 + 2_000);
    });

    it("uses the newest device's last contact when no session is open", () => {
        horizonOf([device('a', { lastContact: T0 - 5_000 }), device('b', { lastContact: T0 - 1_000 }), device('c')]);
        vi.advanceTimersByTime(60_000);
        expect(now()).toBe(T0 - 1_000);
    });

    it('never runs on with the wall clock when no desktop is known', () => {
        horizonOf([]);
        const before = now();
        vi.advanceTimersByTime(60 * 60 * 1000);
        expect(now()).toBe(before);
    });
});
