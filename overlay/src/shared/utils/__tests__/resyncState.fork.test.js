import { afterEach, describe, expect, it, vi } from 'vitest';

import { isResyncing, MAX_RESYNC_MS, setResyncing, withResync } from '../resyncState.js';

describe('resyncState', () => {
    afterEach(() => {
        setResyncing(false);
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('is not resyncing by default', () => {
        expect(isResyncing()).toBe(false);
    });

    it('reports the flag once set', () => {
        setResyncing(true);
        expect(isResyncing()).toBe(true);
    });

    it('clears the flag', () => {
        setResyncing(true);
        setResyncing(false);
        expect(isResyncing()).toBe(false);
    });

    it('holds the flag while the scoped function runs and returns its result', async () => {
        let during;
        const result = await withResync(async () => {
            during = isResyncing();
            return 'done';
        });
        expect(during).toBe(true);
        expect(result).toBe('done');
        expect(isResyncing()).toBe(false);
    });

    it('clears the flag when the scoped function throws', async () => {
        await expect(
            withResync(() => {
                throw new Error('friends request failed');
            })
        ).rejects.toThrow('friends request failed');
        expect(isResyncing()).toBe(false);
    });

    it('clears a flag left set too long, and says so', () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setResyncing(true);
        vi.advanceTimersByTime(MAX_RESYNC_MS - 1);
        expect(isResyncing()).toBe(true);
        vi.advanceTimersByTime(1);
        expect(isResyncing()).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it("does not clear a later resync on an earlier one's timer", () => {
        vi.useFakeTimers();
        setResyncing(true);
        vi.advanceTimersByTime(MAX_RESYNC_MS - 10);
        setResyncing(false);
        setResyncing(true);
        vi.advanceTimersByTime(20);
        expect(isResyncing()).toBe(true);
    });
});
