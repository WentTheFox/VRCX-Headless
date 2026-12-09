import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getUser: vi.fn(),
    applyUser: vi.fn((json) => ({ ...json, applied: true })),
    cachedUsers: new Map()
}));

vi.mock('../user', () => ({ default: { getUser: (...args) => mocks.getUser(...args) } }));
vi.mock('../../coordinators/userCoordinator', () => ({ applyUser: (...args) => mocks.applyUser(...args) }));
vi.mock('../../stores', () => ({ useUserStore: () => ({ cachedUsers: mocks.cachedUsers }) }));

// The limiter's window is module state, so every test gets a fresh module.
let getUserPreferCache;

const id = (n) => `usr_${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;

describe('getUserPreferCache', () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        vi.resetModules();
        ({ getUserPreferCache } = await import('../userCache'));
        mocks.getUser.mockReset().mockImplementation(async ({ userId }) => ({ json: {}, ref: { id: userId } }));
        mocks.applyUser.mockClear();
        mocks.cachedUsers.clear();
        delete globalThis.UserCache;
    });

    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.UserCache;
    });

    test('serves an unseen user from the server cache without calling VRChat', async () => {
        globalThis.UserCache = { get: vi.fn(async (userId) => ({ user: { id: userId }, fetchedAt: 5 })) };
        const result = await getUserPreferCache({ userId: id(1) });
        expect(result.ref.applied).toBe(true);
        expect(result.json.$lastFetch).toBe(5);
        expect(mocks.getUser).not.toHaveBeenCalled();
    });

    test('asks VRChat for a user already in memory (a refresh)', async () => {
        globalThis.UserCache = { get: vi.fn() };
        mocks.cachedUsers.set(id(1), { id: id(1) });
        await getUserPreferCache({ userId: id(1) });
        expect(globalThis.UserCache.get).not.toHaveBeenCalled();
        expect(mocks.getUser).toHaveBeenCalledTimes(1);
    });

    test('falls back to VRChat on a cache miss or a failing cache', async () => {
        globalThis.UserCache = { get: vi.fn(async () => null) };
        await getUserPreferCache({ userId: id(1) });
        globalThis.UserCache = {
            get: vi.fn(async () => {
                throw new Error('rpc down');
            })
        };
        await getUserPreferCache({ userId: id(2) });
        expect(mocks.getUser).toHaveBeenCalledTimes(2);
    });

    test('a burst of unseen users is spread out: at most 10 calls per 10 s, 2 at a time', async () => {
        let inFlight = 0;
        let peak = 0;
        mocks.getUser.mockImplementation(async ({ userId }) => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 100));
            inFlight--;
            return { json: {}, ref: { id: userId } };
        });
        const all = Promise.all(Array.from({ length: 25 }, (_, n) => getUserPreferCache({ userId: id(n) })));

        await vi.advanceTimersByTimeAsync(2_000);
        expect(mocks.getUser).toHaveBeenCalledTimes(10);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.getUser).toHaveBeenCalledTimes(20);
        await vi.advanceTimersByTimeAsync(10_000);
        await all;
        expect(mocks.getUser).toHaveBeenCalledTimes(25);
        expect(peak).toBeLessThanOrEqual(2);
    });

    test('retries after a 429 but not after other errors', async () => {
        mocks.getUser
            .mockRejectedValueOnce('429 Too Many Requests')
            .mockResolvedValueOnce({ json: {}, ref: { id: id(1) } });
        const retried = getUserPreferCache({ userId: id(1) });
        await vi.advanceTimersByTimeAsync(6_000);
        await expect(retried).resolves.toBeTruthy();
        expect(mocks.getUser).toHaveBeenCalledTimes(2);

        mocks.getUser.mockClear().mockRejectedValue('404 Not Found');
        const failed = expect(getUserPreferCache({ userId: id(2) })).rejects.toBe('404 Not Found');
        await vi.advanceTimersByTimeAsync(20_000);
        await failed;
        expect(mocks.getUser).toHaveBeenCalledTimes(1);
    });
});
