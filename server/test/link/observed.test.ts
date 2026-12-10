/**
 * The rules a client applies an `observed` message under
 * (`shared/link/observed.ts`), with recording fakes for upstream.
 */
import { describe, expect, it, vi } from 'vitest';

import { applyObserved, type ObservedActions } from '../../../shared/link/observed.ts';

const ME = 'usr_00000000-0000-4000-8000-00000000000a';

function setUp({ signedIn = true } = {}) {
    let scopeDepth = 0;
    const writesInScope: string[] = [];
    const fns = {
        applyUser: vi.fn(),
        applyCurrentUser: vi.fn(),
        applyPublicProfile: vi.fn(),
        applyGroup: vi.fn(),
        handleGroupList: vi.fn(),
        // Stands for upstream's two writes, made before it returns.
        handleNotification: vi.fn(() => {
            writesInScope.push(scopeDepth > 0 ? 'suppressed' : 'sent');
        }),
        handleNotificationV2: vi.fn(() => {
            writesInScope.push(scopeDepth > 0 ? 'suppressed' : 'sent');
        }),
        handleGroupUserInstances: vi.fn(async () => {})
    };
    const actions = {
        clientId: 'web-client-0001',
        isSignedIn: vi.fn(() => signedIn),
        currentUserId: () => ME,
        appliers: async () => fns,
        withServerWrittenNotifications: <T>(fn: () => T): T => {
            scopeDepth += 1;
            try {
                return fn();
            } finally {
                scopeDepth -= 1;
            }
        },
        setResyncMute: vi.fn()
    } satisfies ObservedActions;
    return { fns, actions, writesInScope };
}

const message = (fields: Record<string, unknown>) => ({ by: null, items: [], kind: 'user', ...fields }) as any;

describe('applyObserved', () => {
    it('drops everything while signed out', async () => {
        const { fns, actions } = setUp({ signedIn: false });
        await applyObserved(message({ kind: 'currentUser', items: [{ id: ME }] }), actions);
        await applyObserved(message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }] }), actions);
        expect(fns.applyCurrentUser).not.toHaveBeenCalled();
        expect(fns.applyUser).not.toHaveBeenCalled();
    });

    it('applies a current user only when it is the signed-in one', async () => {
        const { fns, actions } = setUp();
        await applyObserved(message({ kind: 'currentUser', items: [{ id: 'usr_other' }] }), actions);
        expect(fns.applyCurrentUser).not.toHaveBeenCalled();
        await applyObserved(message({ kind: 'currentUser', items: [{ id: ME }] }), actions);
        expect(fns.applyCurrentUser).toHaveBeenCalledWith({ id: ME });
    });

    it('suppresses notification writes only inside the scope', async () => {
        const { fns, actions, writesInScope } = setUp();
        await applyObserved(message({ kind: 'notification', items: [{ id: 'not_1' }] }), actions);
        await applyObserved(
            message({ kind: 'hiddenFriendRequest', items: [{ id: 'frq_1', type: 'friendRequest' }] }),
            actions
        );
        await applyObserved(message({ kind: 'notificationV2', items: [{ id: 'not_2' }] }), actions);
        expect(writesInScope).toEqual(['suppressed', 'suppressed', 'suppressed']);
        expect(fns.handleNotification.mock.calls).toEqual([
            [{ json: { id: 'not_1' }, params: { notificationId: 'not_1' } }],
            [{ json: { id: 'frq_1', type: 'ignoredFriendRequest' }, params: { notificationId: 'frq_1' } }]
        ]);
        // Outside an observed apply, the same handler's writes go out.
        fns.handleNotification();
        expect(writesInScope.at(-1)).toBe('sent');
    });

    it('applies each kind with its function', async () => {
        const { fns, actions } = setUp();
        await applyObserved(
            message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }, { id: 'usr_2' }] }),
            actions
        );
        await applyObserved(message({ kind: 'publicProfile', items: [{ id: 'usr_1' }] }), actions);
        await applyObserved(message({ kind: 'group', items: [{ id: 'grp_1' }] }), actions);
        await applyObserved(message({ kind: 'groupList', items: [{ id: 'gmem_1', groupId: 'grp_1' }] }), actions);
        await applyObserved(message({ kind: 'notificationV2', items: [{ id: 'nv2_1' }] }), actions);
        await applyObserved(message({ kind: 'groupInstances', items: [{ instances: [] }] }), actions);
        expect(fns.applyUser).toHaveBeenCalledTimes(1);
        expect(fns.applyPublicProfile).toHaveBeenCalledWith({ id: 'usr_1' });
        expect(fns.applyGroup).toHaveBeenCalledWith({ id: 'grp_1' });
        expect(fns.handleGroupList).toHaveBeenCalledWith({ json: [{ id: 'gmem_1', groupId: 'grp_1' }] });
        expect(fns.handleNotificationV2).toHaveBeenCalledWith({
            json: { id: 'nv2_1' },
            params: { notificationId: 'nv2_1' }
        });
        expect(fns.handleGroupUserInstances).toHaveBeenCalledWith({ json: { instances: [] } });
    });

    it('mutes alerts for a catch-up and clears the mute once the applies settle', async () => {
        const { fns, actions } = setUp();
        let finish: () => void = () => {};
        fns.handleGroupUserInstances.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                })
        );
        const applying = applyObserved(
            message({ kind: 'groupInstances', items: [{ instances: [] }], catchUp: true }),
            actions
        );
        await vi.waitFor(() => expect(fns.handleGroupUserInstances).toHaveBeenCalled());
        expect(actions.setResyncMute.mock.calls).toEqual([[true]]);
        finish();
        await applying;
        expect(actions.setResyncMute.mock.calls).toEqual([[true], [false]]);
    });

    it('clears the mute when an apply throws', async () => {
        const { fns, actions } = setUp();
        fns.applyUser.mockImplementation(() => {
            throw new Error('store broke');
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await applyObserved(
            message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }], catchUp: true }),
            actions
        );
        spy.mockRestore();
        expect(actions.setResyncMute.mock.calls).toEqual([[true], [false]]);
    });

    it('keeps the mute while another catch-up is still applying', async () => {
        const { fns, actions } = setUp();
        let finish: () => void = () => {};
        fns.handleGroupUserInstances.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                })
        );
        const slow = applyObserved(message({ kind: 'groupInstances', items: [{}], catchUp: true }), actions);
        await applyObserved(message({ kind: 'user', items: [], catchUp: true }), actions);
        expect(actions.setResyncMute.mock.calls).toEqual([[true]]);
        finish();
        await slow;
        expect(actions.setResyncMute.mock.calls).toEqual([[true], [false]]);
    });

    it('does not mute what is not a catch-up', async () => {
        const { actions } = setUp();
        await applyObserved(message({ kind: 'user', items: [] }), actions);
        expect(actions.setResyncMute).not.toHaveBeenCalled();
    });

    it("ignores a message about this client's own request", async () => {
        const { fns, actions } = setUp();
        await applyObserved(
            message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }], by: 'web-client-0001' }),
            actions
        );
        expect(fns.applyUser).not.toHaveBeenCalled();
        await applyObserved(
            message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }], by: 'desk-0002' }),
            actions
        );
        expect(fns.applyUser).toHaveBeenCalledTimes(1);
    });

    it('applies in the dispatch itself once the functions have loaded, so frames keep their order', () => {
        const { fns, actions } = setUp();
        const loaded = { ...actions, appliers: () => fns };
        void applyObserved(message({ kind: 'user', items: [{ id: 'usr_1', displayName: 'One' }] }), loaded);
        expect(fns.applyUser).toHaveBeenCalledTimes(1);
    });
});
