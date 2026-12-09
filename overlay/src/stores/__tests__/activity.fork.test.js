import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
    getMyTopWorlds: vi.fn(),
    getActivitySyncStateV2: vi.fn(),
    getActivitySessionsV2: vi.fn(),
    getActivitySourceSliceV2: vi.fn(),
    getActivitySourceAfterV2: vi.fn(),
    getActivityBucketCacheV2: vi.fn(),
    runActivityWorkerTask: vi.fn()
}));

vi.mock('../../services/database', () => ({
    database: {
        getMyTopWorlds: mocks.getMyTopWorlds,
        getActivitySyncStateV2: mocks.getActivitySyncStateV2,
        getActivitySessionsV2: mocks.getActivitySessionsV2,
        getActivitySourceSliceV2: mocks.getActivitySourceSliceV2,
        getActivitySourceAfterV2: mocks.getActivitySourceAfterV2,
        getActivityBucketCacheV2: mocks.getActivityBucketCacheV2,
        replaceActivitySessionsV2: vi.fn(),
        upsertActivitySyncStateV2: vi.fn(),
        appendActivitySessionsV2: vi.fn(),
        upsertActivityBucketCacheV2: vi.fn(),
        ACTIVITY_VIEW_KIND: { ACTIVITY: 'activity', OVERLAP: 'overlap' }
    }
}));
vi.mock('../../workers/activityWorkerRunner', () => ({
    runActivityWorkerTask: mocks.runActivityWorkerTask
}));

import { useActivityStore } from '../activity';

describe('useActivityStore', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
    });

    test('rebuilds a persisted cache whose cursor is empty instead of skipping it', async () => {
        // A first build that found no rows in range persists sourceLastCreatedAt = ''.
        mocks.getActivitySyncStateV2.mockResolvedValue({
            userId: 'usr_friend',
            updatedAt: '2026-05-20T07:25:55.197Z',
            isSelf: false,
            sourceLastCreatedAt: '',
            pendingSessionStartAt: null,
            cachedRangeDays: 30
        });
        mocks.getActivitySessionsV2.mockResolvedValue([]);
        mocks.getActivityBucketCacheV2.mockResolvedValue(null);
        const events = [
            { created_at: '2026-12-03T18:00:00.000Z', type: 'Online' },
            { created_at: '2026-12-03T21:00:00.000Z', type: 'Offline' }
        ];
        mocks.getActivitySourceSliceV2.mockResolvedValue(events);
        mocks.runActivityWorkerTask.mockImplementation(async (task) => {
            if (task === 'computeSessionsSnapshot') {
                return {
                    sessions: [{ start: Date.parse(events[0].created_at), end: Date.parse(events[1].created_at) }],
                    pendingSessionStartAt: null
                };
            }
            return { rawBuckets: [], normalizedBuckets: [], peakDay: '', peakTime: '', filteredEventCount: 1 };
        });
        const store = useActivityStore();

        const result = await store.loadActivityView({ userId: 'usr_friend', rangeDays: 30, dayLabels: [] });

        expect(mocks.getActivitySourceSliceV2).toHaveBeenCalledWith({
            userId: 'usr_friend',
            isSelf: false,
            fromDays: 30
        });
        expect(mocks.getActivitySourceAfterV2).not.toHaveBeenCalled();
        expect(result.hasAnyData).toBe(true);
        const cache = await store.getCache('usr_friend');
        expect(cache.sourceLastCreatedAt).toBe('2026-12-03T21:00:00.000Z');
    });

    test('keeps a wider cached range when rebuilding an empty cursor', async () => {
        // A user with no events in the viewed range but an older cached range
        // must not have that range (or its sessions) shrunk by the rebuild.
        mocks.getActivitySyncStateV2.mockResolvedValue({
            userId: 'usr_wide',
            updatedAt: '2026-05-20T07:25:55.197Z',
            isSelf: false,
            sourceLastCreatedAt: '',
            pendingSessionStartAt: null,
            cachedRangeDays: 90
        });
        mocks.getActivitySessionsV2.mockResolvedValue([]);
        mocks.getActivityBucketCacheV2.mockResolvedValue(null);
        mocks.getActivitySourceSliceV2.mockResolvedValue([]);
        mocks.runActivityWorkerTask.mockImplementation(async (task) => {
            if (task === 'computeSessionsSnapshot') {
                return { sessions: [], pendingSessionStartAt: null };
            }
            return { rawBuckets: [], normalizedBuckets: [], peakDay: '', peakTime: '', filteredEventCount: 0 };
        });
        const store = useActivityStore();

        await store.loadActivityView({ userId: 'usr_wide', rangeDays: 30, dayLabels: [] });

        expect(mocks.getActivitySourceSliceV2).toHaveBeenCalledWith({
            userId: 'usr_wide',
            isSelf: false,
            fromDays: 90
        });
        const cache = await store.getCache('usr_wide');
        expect(cache.cachedRangeDays).toBe(90);
    });
});
