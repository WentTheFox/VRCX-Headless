import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    request: vi.fn(),
    applyGroup: vi.fn((json) => ({ ...json, applied: true })),
    cachedGroups: new Map()
}));

vi.mock('../../services/request', () => ({ request: (...args) => mocks.request(...args) }));
vi.mock('../../queries', () => ({ queryClient: {} }));
vi.mock('../../stores', () => ({
    useUserStore: vi.fn(),
    useGroupStore: () => ({ cachedGroups: mocks.cachedGroups })
}));
vi.mock('../../coordinators/groupCoordinator', () => ({ applyGroup: (...args) => mocks.applyGroup(...args) }));

const { default: groupRequest } = await import('../group');

const GROUP = 'grp_00000000-0000-0000-0000-000000000001';
const httpError = (status) => Object.assign(new Error(`${status}`), { status });
const storedGroup = { entity: { id: GROUP, name: 'Old' }, fetchedAt: 3 };

describe('groupRequest.getGroup', () => {
    beforeEach(() => {
        mocks.request.mockReset();
        mocks.applyGroup.mockClear();
        mocks.cachedGroups.clear();
        delete globalThis.EntityCache;
    });

    afterEach(() => {
        delete globalThis.EntityCache;
    });

    test('always asks VRChat first and clears the unavailable flag on success', async () => {
        const getFresh = vi.fn();
        globalThis.EntityCache = { getFresh, get: vi.fn() };
        mocks.request.mockResolvedValue({ id: GROUP, name: 'Live' });

        const result = await groupRequest.getGroup({ groupId: GROUP, includeRoles: true });

        expect(getFresh).not.toHaveBeenCalled();
        expect(globalThis.EntityCache.get).not.toHaveBeenCalled();
        expect(mocks.request).toHaveBeenCalledWith(`groups/${GROUP}`, {
            method: 'GET',
            params: { includeRoles: true }
        });
        expect(result.json).toMatchObject({ name: 'Live', $unavailable: false, $rebuiltFromHistory: false });
        expect(result.ref.applied).toBe(true);
    });

    test.each([404, 403, -1])('serves the stored copy after a %i', async (status) => {
        globalThis.EntityCache = { getFresh: vi.fn(), get: vi.fn(async () => storedGroup) };
        mocks.request.mockRejectedValue(httpError(status));

        const result = await groupRequest.getGroup({ groupId: GROUP });

        expect(globalThis.EntityCache.get).toHaveBeenCalledWith('group', GROUP);
        expect(result.json).toMatchObject({
            name: 'Old',
            $lastFetch: 3,
            $unavailable: true,
            $rebuiltFromHistory: false
        });
        expect(result.ref.applied).toBe(true);
    });

    test('flags a stored copy that was rebuilt from history', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(), get: vi.fn(async () => ({ ...storedGroup, backfilled: true })) };
        mocks.request.mockRejectedValue(httpError(404));

        const result = await groupRequest.getGroup({ groupId: GROUP });

        expect(result.json).toMatchObject({ $unavailable: true, $rebuiltFromHistory: true });
    });

    test('falls back to the in-memory group when the server has no copy', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(), get: vi.fn(async () => null) };
        mocks.cachedGroups.set(GROUP, { id: GROUP, name: 'In memory', roles: [] });
        mocks.request.mockRejectedValue(httpError(404));

        const result = await groupRequest.getGroup({ groupId: GROUP });

        expect(result.json).toMatchObject({ name: 'In memory', $unavailable: true });
    });

    test('rethrows when nothing has the group, or for other failures', async () => {
        globalThis.EntityCache = { getFresh: vi.fn(), get: vi.fn(async () => null) };
        mocks.cachedGroups.set(GROUP, { id: GROUP, name: '' });
        mocks.request.mockRejectedValue(httpError(404));
        await expect(groupRequest.getGroup({ groupId: GROUP })).rejects.toMatchObject({ status: 404 });

        globalThis.EntityCache.get.mockClear();
        mocks.request.mockRejectedValue(httpError(500));
        await expect(groupRequest.getGroup({ groupId: GROUP })).rejects.toMatchObject({ status: 500 });
        expect(globalThis.EntityCache.get).not.toHaveBeenCalled();
    });
});
