import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    request: vi.fn(),
    applyWorld: vi.fn((json) => ({ ...json, applied: true }))
}));

vi.mock('../../services/request', () => ({ request: (...args) => mocks.request(...args) }));
vi.mock('../../queries', () => ({
    patchAndRefetchActiveQuery: vi.fn(),
    queryKeys: { world: (worldId) => ['world', worldId], avatar: (avatarId) => ['avatar', avatarId] }
}));
vi.mock('../../coordinators/worldCoordinator', () => ({ applyWorld: (...args) => mocks.applyWorld(...args) }));
vi.mock('../../coordinators/userCoordinator', () => ({ applyCurrentUser: vi.fn() }));

const { default: worldRequest } = await import('../world');
const { default: avatarRequest } = await import('../avatar');
const { getFreshEntity, getStoredEntity, isUnavailableEntityError } = await import('../entityCache');

const WORLD = 'wrld_00000000-0000-0000-0000-000000000001';
const AVATAR = 'avtr_00000000-0000-0000-0000-000000000002';
const httpError = (status) => Object.assign(new Error(`${status}`), { status });
const freshWorld = { entity: { id: WORLD, name: 'Fresh' }, fetchedAt: 5 };
const storedWorld = { entity: { id: WORLD, name: 'Old' }, fetchedAt: 3 };

describe('worldRequest.getWorld', () => {
    beforeEach(() => {
        mocks.request.mockReset();
        mocks.applyWorld.mockClear();
        delete globalThis.EntityCache;
    });

    afterEach(() => {
        delete globalThis.EntityCache;
    });

    test('answers from the short cache-first window without calling VRChat', async () => {
        const getFresh = vi.fn(async () => freshWorld);
        globalThis.EntityCache = { getFresh, get: vi.fn() };

        const result = await worldRequest.getWorld({ worldId: WORLD });

        expect(getFresh).toHaveBeenCalledWith('world', WORLD);
        expect(mocks.request).not.toHaveBeenCalled();
        expect(result.json.name).toBe('Fresh');
        expect(result.json.$lastFetch).toBe(5);
        // A fresh-cache answer is a live answer, so it clears the flags too.
        expect(result.json).toMatchObject({ $unavailable: false, $rebuiltFromHistory: false });
        expect(result.ref.applied).toBe(true);
    });

    test('asks VRChat when nothing is fresh, then returns live data', async () => {
        const getFresh = vi.fn(async () => null);
        globalThis.EntityCache = { getFresh, get: vi.fn() };
        mocks.request.mockResolvedValue({ id: WORLD, name: 'Live' });

        const result = await worldRequest.getWorld({ worldId: WORLD });

        expect(getFresh).toHaveBeenCalledWith('world', WORLD);
        expect(result.json.name).toBe('Live');
        expect(globalThis.EntityCache.get).not.toHaveBeenCalled();
        // A live answer clears any unavailable flags an earlier answer left on the cached ref.
        expect(mocks.applyWorld).toHaveBeenCalledWith({
            id: WORLD,
            name: 'Live',
            $unavailable: false,
            $rebuiltFromHistory: false
        });
    });

    test('force skips the cache-first window but keeps the gone fallback', async () => {
        const getFresh = vi.fn();
        globalThis.EntityCache = { getFresh, get: vi.fn(async () => storedWorld) };
        mocks.request.mockRejectedValue(httpError(404));

        const result = await worldRequest.getWorld({ worldId: WORLD }, { force: true });

        expect(getFresh).not.toHaveBeenCalled();
        expect(globalThis.EntityCache.get).toHaveBeenCalledWith('world', WORLD);
        expect(result.json.name).toBe('Old');
    });

    test('serves the last stored copy when VRChat says the world is gone', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn(async () => storedWorld) };
        mocks.request.mockRejectedValue(httpError(404));

        const result = await worldRequest.getWorld({ worldId: WORLD });

        expect(globalThis.EntityCache.get).toHaveBeenCalledWith('world', WORLD);
        expect(result.json.name).toBe('Old');
        expect(result.json.$lastFetch).toBe(3);
        expect(result.json).toMatchObject({ $unavailable: true, $rebuiltFromHistory: false });
        expect(result.ref.applied).toBe(true);
    });

    test('flags a stored copy that was rebuilt from history', async () => {
        globalThis.EntityCache = {
            getFresh: vi.fn(async () => null),
            get: vi.fn(async () => ({ ...storedWorld, backfilled: true }))
        };
        mocks.request.mockRejectedValue(httpError(404));

        const result = await worldRequest.getWorld({ worldId: WORLD });

        expect(result.json).toMatchObject({ $unavailable: true, $rebuiltFromHistory: true });
    });

    test('falls back for request.js’s repeat-failure -1 as well', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn(async () => storedWorld) };
        mocks.request.mockRejectedValue(httpError(-1));

        expect((await worldRequest.getWorld({ worldId: WORLD })).json.name).toBe('Old');
    });

    test('rethrows a non-unavailable failure without asking the long cache', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn() };
        mocks.request.mockRejectedValue(httpError(500));

        await expect(worldRequest.getWorld({ worldId: WORLD })).rejects.toMatchObject({ status: 500 });
        expect(globalThis.EntityCache.get).not.toHaveBeenCalled();
    });

    test('rethrows when the cache has nothing', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn(async () => null) };
        mocks.request.mockRejectedValue(httpError(404));

        await expect(worldRequest.getWorld({ worldId: WORLD })).rejects.toMatchObject({ status: 404 });
    });
});

describe('avatarRequest.getAvatar', () => {
    const freshAvatar = { entity: { id: AVATAR, name: 'Fresh' }, fetchedAt: 7 };
    const storedAvatar = { entity: { id: AVATAR, name: 'Old' }, fetchedAt: 3 };

    beforeEach(() => {
        mocks.request.mockReset();
        delete globalThis.EntityCache;
    });

    afterEach(() => {
        delete globalThis.EntityCache;
    });

    test('answers from the short cache-first window without calling VRChat', async () => {
        const getFresh = vi.fn(async () => freshAvatar);
        globalThis.EntityCache = { getFresh, get: vi.fn() };

        const result = await avatarRequest.getAvatar({ avatarId: AVATAR });

        expect(getFresh).toHaveBeenCalledWith('avatar', AVATAR);
        expect(mocks.request).not.toHaveBeenCalled();
        expect(result.json.name).toBe('Fresh');
        expect(result.json.$lastFetch).toBe(7);
        expect(result.json).toMatchObject({ $unavailable: false, $rebuiltFromHistory: false });
    });

    test('asks VRChat when nothing is fresh, then returns live data with the flags cleared', async () => {
        const getFresh = vi.fn(async () => null);
        globalThis.EntityCache = { getFresh, get: vi.fn() };
        mocks.request.mockResolvedValue({ id: AVATAR, name: 'Live' });

        const result = await avatarRequest.getAvatar({ avatarId: AVATAR });

        expect(getFresh).toHaveBeenCalledWith('avatar', AVATAR);
        expect(globalThis.EntityCache.get).not.toHaveBeenCalled();
        // The dialog's ref is the shared avatar cache entry, so a live answer has
        // to clear whatever an earlier unavailable one merged into it.
        expect(result.json).toEqual({
            id: AVATAR,
            name: 'Live',
            $unavailable: false,
            $rebuiltFromHistory: false
        });
    });

    test('serves the last stored copy for a private/deleted avatar', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn(async () => storedAvatar) };
        mocks.request.mockRejectedValue(httpError(403));

        const result = await avatarRequest.getAvatar({ avatarId: AVATAR });

        expect(globalThis.EntityCache.get).toHaveBeenCalledWith('avatar', AVATAR);
        expect(result.json.name).toBe('Old');
        expect(result.json.$lastFetch).toBe(3);
        expect(result.json.$unavailable).toBe(true);
    });

    test('rethrows when the cache has nothing', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(async () => null), get: vi.fn(async () => null) };
        mocks.request.mockRejectedValue(httpError(404));

        await expect(avatarRequest.getAvatar({ avatarId: AVATAR })).rejects.toMatchObject({ status: 404 });
    });
});

describe('entity cache reads', () => {
    afterEach(() => {
        delete globalThis.EntityCache;
    });

    test('returns null without a platform cache', async () => {
        expect(await getFreshEntity('world', WORLD)).toBeNull();
        expect(await getStoredEntity('world', WORLD)).toBeNull();
    });

    test('returns null when the RPC fails or names a different entity', async () => {
        globalThis.EntityCache = {
            getFresh: vi.fn(async () => {
                throw new Error('rpc down');
            }),
            get: vi.fn(async () => ({ entity: { id: AVATAR }, fetchedAt: 5 }))
        };
        expect(await getFreshEntity('world', WORLD)).toBeNull();
        expect(await getStoredEntity('world', WORLD)).toBeNull();
    });

    test('classifies unavailable errors', () => {
        expect(isUnavailableEntityError(httpError(403))).toBe(true);
        expect(isUnavailableEntityError(httpError(404))).toBe(true);
        expect(isUnavailableEntityError(httpError(-1))).toBe(true);
        expect(isUnavailableEntityError(httpError(500))).toBe(false);
        expect(isUnavailableEntityError(new Error('no status'))).toBe(false);
        expect(isUnavailableEntityError(undefined)).toBe(false);
    });
});
