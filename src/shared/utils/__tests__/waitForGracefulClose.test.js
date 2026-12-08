import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { waitForGracefulClose } from '../waitForGracefulClose';

describe('waitForGracefulClose', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.AppApi;
    });

    it('resolves true once a later read sees the clean quit', async () => {
        const reads = [false, false, true];
        globalThis.AppApi = { VrcClosedGracefully: vi.fn(async () => reads.shift()) };
        const result = waitForGracefulClose();
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toBe(true);
        expect(globalThis.AppApi.VrcClosedGracefully).toHaveBeenCalledTimes(3);
    });

    it('resolves false after every attempt read false', async () => {
        globalThis.AppApi = { VrcClosedGracefully: vi.fn(async () => false) };
        const result = waitForGracefulClose({ attempts: 4, intervalMs: 1000 });
        await vi.advanceTimersByTimeAsync(5000);
        await expect(result).resolves.toBe(false);
        expect(globalThis.AppApi.VrcClosedGracefully).toHaveBeenCalledTimes(4);
    });
});
