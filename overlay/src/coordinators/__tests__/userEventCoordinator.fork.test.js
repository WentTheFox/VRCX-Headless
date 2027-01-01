import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    friends: new Map(),
    addGPSToDatabase: vi.fn()
}));

vi.mock('../../shared/utils', () => ({
    getGroupName: vi.fn().mockResolvedValue(''),
    getWorldName: vi.fn().mockResolvedValue('World'),
    parseLocation: () => ({})
}));
vi.mock('../../services/database', () => ({ database: { addGPSToDatabase: mocks.addGPSToDatabase } }));
vi.mock('../avatarCoordinator', () => ({ getAvatarName: vi.fn() }));
vi.mock('../../stores/feed', () => ({ useFeedStore: () => ({ addFeedEntry: vi.fn() }) }));
vi.mock('../../stores/friend', () => ({ useFriendStore: () => ({ friends: mocks.friends }) }));
vi.mock('../../stores/group', () => ({ useGroupStore: () => ({ groupDialog: {} }) }));
vi.mock('../../stores/instance', () => ({
    useInstanceStore: () => ({ applyWorldDialogInstances: vi.fn(), applyGroupDialogInstances: vi.fn() })
}));
vi.mock('../../stores/notification', () => ({ useNotificationStore: () => ({ queueFeedNoty: vi.fn() }) }));
vi.mock('../../stores/sharedFeed', () => ({ useSharedFeedStore: () => ({ addEntry: vi.fn() }) }));
vi.mock('../../stores/user', () => ({
    useUserStore: () => ({
        state: { instancePlayerCount: new Map() },
        userDialog: { $location: {} },
        applyUserDialogLocation: vi.fn()
    })
}));
vi.mock('../../stores/world', () => ({ useWorldStore: () => ({ worldDialog: {} }) }));

import { runHandleUserUpdateFlow } from '../userEventCoordinator';

const destination = 'wrld_a:1';

describe('arriving after coming online while travelling', () => {
    let ref;

    beforeEach(() => {
        mocks.addGPSToDatabase.mockReset();
        ref = { id: 'usr_a', displayName: 'A', $previousLocation: '', $travelingToTime: 0 };
        mocks.friends = new Map([[ref.id, { ref }]]);
    });

    test('records the instance, with nowhere travelled from', async () => {
        await runHandleUserUpdateFlow(ref, { location: ['traveling', 'offline'] });
        await runHandleUserUpdateFlow(ref, { location: [destination, 'traveling', 0] });

        expect(mocks.addGPSToDatabase).toHaveBeenCalledWith(
            expect.objectContaining({ location: destination, previousLocation: '' })
        );
    });

    test('records it when it is the instance they went offline from', async () => {
        await runHandleUserUpdateFlow(ref, { location: ['offline', destination, 0] });
        ref.$previousLocation = ''; // coming online clears it
        await runHandleUserUpdateFlow(ref, { location: ['traveling', 'offline'] });
        await runHandleUserUpdateFlow(ref, { location: [destination, 'traveling', 0] });

        expect(mocks.addGPSToDatabase).toHaveBeenCalledOnce();
    });

    test('still records nothing for a location that appears straight from offline', async () => {
        await runHandleUserUpdateFlow(ref, { location: [destination, 'offline', 0] });

        expect(mocks.addGPSToDatabase).not.toHaveBeenCalled();
    });
});
