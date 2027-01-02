/**
 * The upstream loaders a resync reruns (`client-web/shims/resync-loaders.ts`):
 * each `call` entry reaches the upstream function it names. The loaders import
 * upstream lazily, so a wrong path or name shows only when one runs.
 */
import { describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => {
    const calls: string[] = [];
    const record = (name: string) => async () => {
        calls.push(name);
    };
    return { calls, record };
});

vi.mock('../../../vrcx-patched/src/coordinators/avatarCoordinator.js', () => ({
    getAvatarHistory: upstream.record('getAvatarHistory')
}));
vi.mock('../../../vrcx-patched/src/coordinators/favoriteCoordinator.js', () => ({
    initFavorites: upstream.record('initFavorites')
}));
vi.mock('../../../vrcx-patched/src/coordinators/groupCoordinator.js', () => ({
    initUserGroups: upstream.record('initUserGroups')
}));
vi.mock('../../../vrcx-patched/src/coordinators/moderationCoordinator.js', () => ({
    runRefreshPlayerModerationsFlow: upstream.record('runRefreshPlayerModerationsFlow')
}));
vi.mock('../../../vrcx-patched/src/coordinators/memoCoordinator.js', () => ({
    getAllUserMemos: upstream.record('getAllUserMemos'),
    getAllGroupMemos: upstream.record('getAllGroupMemos')
}));
vi.mock('../../../vrcx-patched/src/stores/friend.js', () => ({
    useFriendStore: () => ({ updateOnlineFriendCounter: upstream.record('updateOnlineFriendCounter') })
}));
vi.mock('../../../vrcx-patched/src/stores/instance.js', () => ({
    useInstanceStore: () => ({ getInstanceJoinHistory: upstream.record('getInstanceJoinHistory') })
}));
vi.mock('../../../vrcx-patched/src/stores/sharedFeed.js', () => ({
    useSharedFeedStore: () => ({ loadSharedFeed: upstream.record('loadSharedFeed') })
}));
vi.mock('../../../vrcx-patched/src/stores/user.js', () => ({
    useUserStore: () => ({ initUserNotes: upstream.record('initUserNotes') })
}));

const { LOGIN_LOADERS } = await import('../../../client-web/shims/resync-loaders.ts');

describe('login loaders', () => {
    it('each one a resync calls reaches its upstream function', async () => {
        for (const loader of LOGIN_LOADERS) {
            if (loader.decision === 'call') {
                await loader.run();
            }
        }
        expect(upstream.calls.toSorted()).toEqual([
            'getAllGroupMemos',
            'getAllUserMemos',
            'getAvatarHistory',
            'getInstanceJoinHistory',
            'initFavorites',
            'initUserGroups',
            'initUserNotes',
            'loadSharedFeed',
            'runRefreshPlayerModerationsFlow',
            'updateOnlineFriendCounter'
        ]);
    });
});
