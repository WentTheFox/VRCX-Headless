import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    groupStore: {},
    notificationStore: { handleNotification: vi.fn() },
    getGroup: vi.fn(),
    request: vi.fn(),
    failedGetRequests: new Map()
}));

vi.mock('../../stores/group', () => ({ useGroupStore: () => mocks.groupStore }));
vi.mock('../../stores/notification', () => ({ useNotificationStore: () => mocks.notificationStore }));
vi.mock('../../stores/user', () => ({
    useUserStore: () => ({ currentUser: { id: 'usr_me' }, subsetOfLanguages: {} })
}));
vi.mock('../../api', () => ({
    queryRequest: {},
    groupRequest: { getGroup: (...args) => mocks.getGroup(...args) }
}));
vi.mock('../../services/request', () => ({
    request: (...args) => mocks.request(...args),
    failedGetRequests: mocks.failedGetRequests
}));
vi.mock('../../queries', () => ({ patchGroupFromEvent: vi.fn() }));
vi.mock('../searchIndexCoordinator', () => ({
    syncGroupSearchIndex: vi.fn(),
    removeGroupSearchIndex: vi.fn(),
    clearGroupSearchIndex: vi.fn()
}));
vi.mock('../../services/database', () => ({ database: {} }));
vi.mock('../../services/config', () => ({ default: { setString: vi.fn() } }));

import { RECHECK_DELAYS_MS } from '../groupLeaveMessage';
import { onGroupLeft } from '../groupCoordinator';

const groupId = 'grp_a';
const notFound = () => Object.assign(new Error('404'), { status: 404 });
const answer = (json) => ({ json: { id: groupId, name: 'Group', ...json } });
const messages = () => mocks.notificationStore.handleNotification.mock.calls.map(([args]) => args.json.message);
const waitOut = () => vi.advanceTimersByTimeAsync(RECHECK_DELAYS_MS.reduce((a, b) => a + b));

describe('onGroupLeft', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.notificationStore.handleNotification.mockClear();
        mocks.getGroup.mockReset().mockResolvedValue(answer({ membershipStatus: 'inactive' }));
        mocks.request.mockReset().mockResolvedValue({ id: groupId });
        mocks.groupStore = {
            cachedGroups: new Map(),
            currentUserGroups: new Map([[groupId, { id: groupId }]]),
            currentUserGroupsInit: true,
            groupDialog: {}
        };
    });

    afterEach(() => vi.useRealTimers());

    test('logs a group that keeps answering as left', async () => {
        await onGroupLeft(groupId);
        expect(mocks.groupStore.currentUserGroups.has(groupId)).toBe(false);
        await waitOut();

        expect(messages()).toEqual(['Left group']);
        expect(mocks.request).toHaveBeenCalledTimes(RECHECK_DELAYS_MS.length);
    });

    test('logs a group that answers 404 a little later as deleted', async () => {
        mocks.request.mockResolvedValueOnce({ id: groupId }).mockRejectedValue(notFound());
        await onGroupLeft(groupId);
        await waitOut();

        expect(messages()).toEqual(['Group deleted']);
    });

    // The API's fallback to the stored copy, which still has the membership in it.
    test('logs a group already gone at once, though its stored copy says member', async () => {
        mocks.getGroup.mockResolvedValue(answer({ membershipStatus: 'member', $unavailable: true }));
        mocks.request.mockRejectedValue(notFound());
        await onGroupLeft(groupId);
        await vi.advanceTimersByTimeAsync(0);

        expect(messages()).toEqual(['Group deleted']);
    });

    test('logs nothing while VRChat still says member', async () => {
        mocks.getGroup.mockResolvedValue(answer({ membershipStatus: 'member' }));
        await onGroupLeft(groupId);
        await waitOut();

        expect(messages()).toEqual([]);
        expect(mocks.groupStore.currentUserGroups.has(groupId)).toBe(true);
    });

    test('logs once when the pipeline and presence both report it', async () => {
        await Promise.all([onGroupLeft(groupId), onGroupLeft(groupId)]);
        await waitOut();

        expect(messages()).toEqual(['Left group']);
    });
});
