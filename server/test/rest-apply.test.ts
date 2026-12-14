/**
 * Each observed kind is applied with upstream's function and the argument
 * upstream's own call site gives it, on a copy of what the answer carried.
 */
import { describe, expect, it, vi } from 'vitest';

import { applyRestItems } from '../src/ingest/rest-apply.ts';

function recordingFunctions() {
    return {
        applyUser: vi.fn(),
        applyCurrentUser: vi.fn(),
        applyPublicProfile: vi.fn(),
        applyGroup: vi.fn(),
        handleGroupList: vi.fn(),
        handleNotification: vi.fn(),
        handleNotificationV2: vi.fn(),
        logPendingFriendRequestImport: vi.fn(),
        // Present only to show that no kind reaches it.
        handlePipelineNotification: vi.fn()
    };
}

function apply(kind: Parameters<typeof applyRestItems>[0], items: unknown[]) {
    const fns = recordingFunctions();
    applyRestItems(kind, items, fns);
    return fns;
}

const USER = { id: 'usr_1', displayName: 'One' };

describe('applyRestItems', () => {
    it('applies each user, skipping an entry without a name as the friends list does', () => {
        const fns = apply('user', [USER, { id: 'usr_2' }, { id: 'usr_3', displayName: 'Three' }]);
        expect(fns.applyUser.mock.calls.map(([json]) => json.id)).toEqual(['usr_1', 'usr_3']);
    });

    it('applies the current user and a public profile as they came', () => {
        expect(apply('currentUser', [USER]).applyCurrentUser).toHaveBeenCalledWith(USER);
        const profile = { id: 'usr_1', bio: 'hello', $lastFetch: 5 };
        expect(apply('publicProfile', [profile]).applyPublicProfile).toHaveBeenCalledWith(profile);
    });

    it('applies a group, and the current user group list through handleGroupList', () => {
        const group = { id: 'grp_1', name: 'G' };
        expect(apply('group', [group]).applyGroup).toHaveBeenCalledWith(group);
        const list = [{ id: 'gmem_1', groupId: 'grp_1' }];
        expect(apply('groupList', list).handleGroupList).toHaveBeenCalledWith({ json: list });
    });

    it('applies notifications through handleNotification with their id', () => {
        const json = { id: 'not_1', type: 'invite' };
        const fns = apply('notification', [json]);
        expect(fns.handleNotification).toHaveBeenCalledWith({ json, params: { notificationId: 'not_1' } });
        expect(fns.handlePipelineNotification).not.toHaveBeenCalled();
    });

    it('applies a hidden friend request as ignored, and records when it arrived', () => {
        const json = {
            id: 'frq_1',
            type: 'friendRequest',
            senderUserId: 'usr_2',
            senderUsername: 'Two',
            created_at: '2026-12-01T00:00:00.000Z'
        };
        const fns = apply('hiddenFriendRequest', [json]);
        expect(fns.handleNotification).toHaveBeenCalledWith({
            json: { ...json, type: 'ignoredFriendRequest' },
            params: { notificationId: 'frq_1' }
        });
        expect(fns.logPendingFriendRequestImport).toHaveBeenCalledWith('usr_2', 'Two', '2026-12-01T00:00:00.000Z');
        expect(fns.handlePipelineNotification).not.toHaveBeenCalled();
    });

    it('applies v2 notifications through handleNotificationV2', () => {
        const json = { id: 'nv2_1' };
        const fns = apply('notificationV2', [json]);
        expect(fns.handleNotificationV2).toHaveBeenCalledWith({ json, params: { notificationId: 'nv2_1' } });
        expect(fns.handleNotification).not.toHaveBeenCalled();
    });

    it("leaves group instances to the server's own loop", () => {
        const fns = apply('groupInstances', [{ instances: [] }]);
        for (const fn of Object.values(fns)) {
            expect(fn).not.toHaveBeenCalled();
        }
    });

    it('gives each function a copy, so what the server applies cannot change what was observed', () => {
        const fns = recordingFunctions();
        fns.handleGroupList.mockImplementation(({ json }) => {
            for (const item of json) {
                item.id = item.groupId;
            }
        });
        const list = [{ id: 'gmem_1', groupId: 'grp_1' }];
        applyRestItems('groupList', list, fns);
        expect(list[0].id).toBe('gmem_1');
    });
});
