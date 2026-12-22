/**
 * The web client's link actions (`client-web/shims/link-actions.ts`): each
 * calls the upstream function it stands for, with upstream mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
    watchState: { isLoggedIn: true, isFriendsLoaded: true },
    wsState: { connected: false },
    handleGroupUserInstances: vi.fn(),
    getCurrentUser: vi.fn(async () => {}),
    getUsersGroupInstances: vi.fn(async () => ({ json: { instances: [] } })),
    refreshFriends: vi.fn(async () => {}),
    runInitFriendsListFlow: vi.fn(async (_t: unknown) => {}),
    seedFriendOnlineSince: vi.fn(async (_store: unknown) => {}),
    syncFriendSearchIndex: vi.fn(),
    tryApplyFriendOrder: vi.fn(async () => {}),
    getAllUserStats: vi.fn(async () => {}),
    t: (key: string) => key,
    friendStore: null as any,
    handleConfigFrame: vi.fn(),
    revalidateConfigCache: vi.fn(async () => []),
    toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
    rpcCall: vi.fn(),
    refreshPrintTable: vi.fn(async () => {}),
    notificationStore: {
        inventoryBundleDialog: { visible: false, bundles: [] as { id: string }[] },
        freeStoreItemDialog: { visible: false, listings: [] as { id: string }[] },
        handleNotification: vi.fn(),
        handleNotificationV2: vi.fn(),
        handlePipelineNotification: vi.fn()
    }
}));

vi.mock('../../../vrcx-patched/src/services/watchState.js', () => ({ watchState: upstream.watchState }));
vi.mock('../../../vrcx-patched/src/services/websocket.js', () => ({ wsState: upstream.wsState }));
vi.mock('../../../vrcx-patched/src/coordinators/groupCoordinator.js', () => ({
    handleGroupUserInstances: upstream.handleGroupUserInstances,
    applyGroup: vi.fn(),
    handleGroupList: vi.fn()
}));
vi.mock('../../../vrcx-patched/src/coordinators/userCoordinator.js', () => ({
    applyUser: vi.fn(),
    applyCurrentUser: vi.fn(),
    applyPublicProfile: vi.fn(),
    getCurrentUser: upstream.getCurrentUser
}));
vi.mock('../../../vrcx-patched/src/stores/user.js', () => ({
    useUserStore: () => ({ currentUser: { id: 'usr_me' } })
}));
vi.mock('../../../vrcx-patched/src/api/index.ts', () => ({
    groupRequest: { getUsersGroupInstances: upstream.getUsersGroupInstances }
}));
upstream.friendStore = {
    friends: new Map([
        ['usr_a', { id: 'usr_a' }],
        ['usr_b', { id: 'usr_b' }]
    ]),
    refreshFriends: upstream.refreshFriends,
    tryApplyFriendOrder: upstream.tryApplyFriendOrder,
    getAllUserStats: upstream.getAllUserStats
};
vi.mock('../../../vrcx-patched/src/stores/friend.js', () => ({ useFriendStore: () => upstream.friendStore }));
vi.mock('../../../vrcx-patched/src/stores/notification/index.js', () => ({
    useNotificationStore: () => upstream.notificationStore
}));
vi.mock('../../../vrcx-patched/src/stores/gallery.js', () => ({
    useGalleryStore: () => ({ refreshPrintTable: upstream.refreshPrintTable })
}));
vi.mock('../../../vrcx-patched/src/coordinators/friendSyncCoordinator.js', () => ({
    runInitFriendsListFlow: upstream.runInitFriendsListFlow,
    seedFriendOnlineSince: upstream.seedFriendOnlineSince
}));
vi.mock('../../../vrcx-patched/src/coordinators/searchIndexCoordinator.js', () => ({
    syncFriendSearchIndex: upstream.syncFriendSearchIndex
}));
vi.mock('../../../vrcx-patched/src/plugins/i18n.js', () => ({ i18n: { global: { t: upstream.t } } }));
vi.mock('../../../client-web/shims/config-sync.ts', () => ({
    handleConfigFrame: upstream.handleConfigFrame,
    revalidateConfigCache: upstream.revalidateConfigCache
}));
vi.mock('vue-sonner', () => ({ toast: upstream.toast }));
vi.mock('../../../client-web/shims/rpc-client.ts', () => ({ rpcCall: upstream.rpcCall, clientId: 'web-client-0001' }));

const { buildWebLinkActions } = await import('../../../client-web/shims/link-actions.ts');
const { AppDebug } = await import('../../../vrcx-patched/src/services/appConfig.js');
const { webApiTarget } = await import('../../../client-web/shims/webapi-target.ts');

function build() {
    const standIn = { deliver: vi.fn() } as any;
    const onProtocolMismatch = vi.fn();
    const onSessionEnded = vi.fn();
    const onStateChange = vi.fn();
    const rowRouter = { applyRow: vi.fn(), applyChanged: vi.fn() };
    const tempAutoAccept = { restoreTempAutoAccept: vi.fn(async () => {}) };
    const actions = buildWebLinkActions({
        standIn,
        onProtocolMismatch,
        onSessionEnded,
        onStateChange,
        rowRouter,
        tempAutoAccept
    });
    return { actions, standIn, onProtocolMismatch, onSessionEnded, onStateChange, rowRouter, tempAutoAccept };
}

beforeEach(() => {
    vi.clearAllMocks();
    upstream.watchState.isLoggedIn = true;
    upstream.watchState.isFriendsLoaded = true;
});

describe('web link actions', () => {
    it('hands row and changed messages to the row router', () => {
        const { actions, rowRouter } = build();
        const row = { t: 'row' as const, seq: 1, set: 'feed.gps' as const, rows: [{ rowId: 1 }] };
        const changed = { t: 'changed', seq: 2, set: 'friendLog', by: null } as const;
        actions.applyRow(row);
        actions.applyChanged(changed);
        expect(rowRouter.applyRow).toHaveBeenCalledWith(row);
        expect(rowRouter.applyChanged).toHaveBeenCalledWith(changed);
    });

    it('reloads the temporary auto-accept list on its changed message from elsewhere, and on each connect', () => {
        const { actions, rowRouter, tempAutoAccept, onStateChange } = build();
        actions.applyChanged({ t: 'changed', seq: 1, set: 'tempAutoAccept', by: null });
        actions.applyChanged({ t: 'changed', seq: 2, set: 'tempAutoAccept', by: 'web-client-0001' });
        expect(tempAutoAccept.restoreTempAutoAccept).toHaveBeenCalledTimes(1);
        expect(rowRouter.applyChanged).not.toHaveBeenCalled();
        actions.onStateChange('connected');
        actions.onStateChange('reconnecting');
        expect(tempAutoAccept.restoreTempAutoAccept).toHaveBeenCalledTimes(2);
        expect(onStateChange.mock.calls).toEqual([['connected'], ['reconnecting']]);
    });

    it('shows a notification the server handled, without its automatic replies', async () => {
        const { actions } = build();
        const json = { id: 'not_1', type: 'requestInvite', senderUserId: 'usr_a' };
        actions.applyNotification(json);
        await vi.waitFor(() =>
            expect(upstream.notificationStore.handleNotification).toHaveBeenCalledWith({
                json,
                params: { notificationId: 'not_1' }
            })
        );
        expect(upstream.notificationStore.handlePipelineNotification).not.toHaveBeenCalled();
    });

    it('keeps a notification handed on during a resync muted, though its store loads after the resync ends', async () => {
        const { isResyncing } = await import('../../../vrcx-patched/src/shared/utils/resyncState.js');
        const { actions } = build();
        const mutedWhenShown: boolean[] = [];
        upstream.notificationStore.handleNotification.mockImplementation(() => mutedWhenShown.push(isResyncing()));
        actions.setResyncing(true);
        // The resync's held messages go out just before it unmutes.
        actions.applyNotification({ id: 'not_held', type: 'invite', senderUserId: 'usr_a' });
        actions.setResyncing(false);
        await vi.waitFor(() => expect(mutedWhenShown).toEqual([true]));
        expect(isResyncing()).toBe(false);
        actions.applyNotification({ id: 'not_live', type: 'invite', senderUserId: 'usr_a' });
        await vi.waitFor(() => expect(mutedWhenShown).toEqual([true, false]));
        upstream.notificationStore.handleNotification.mockReset();
    });

    it('shows a toast notice at its level', () => {
        const { actions } = build();
        actions.applyNotice({ t: 'notice', seq: 1, kind: 'toast', level: 'info', text: 'Auto invite sent to Bob' });
        expect(upstream.toast.info).toHaveBeenCalledWith('Auto invite sent to Bob');
    });

    it('refreshes the prints when the server deleted an old one', async () => {
        const { actions } = build();
        actions.applyNotice({ t: 'notice', seq: 1, kind: 'toast', level: 'info', text: 'Auto invite sent to Bob' });
        actions.applyNotice({
            t: 'notice',
            seq: 2,
            kind: 'toast',
            level: 'info',
            text: 'Old print automatically deleted: prnt_1'
        });
        await vi.waitFor(() => expect(upstream.refreshPrintTable).toHaveBeenCalledTimes(1));
        expect(upstream.toast.info).toHaveBeenCalledWith('Old print automatically deleted: prnt_1');
    });

    it("adds what the server's checks found to this client's dialogs, once each", async () => {
        const { actions } = build();
        const dialog = upstream.notificationStore.inventoryBundleDialog;
        actions.applyNotice({ t: 'notice', seq: 1, kind: 'inventoryBundles', items: [{ id: 'inv_1' }] });
        await vi.waitFor(() => expect(dialog.visible).toBe(true));
        actions.applyNotice({
            t: 'notice',
            seq: 2,
            kind: 'inventoryBundles',
            items: [{ id: 'inv_1' }, { id: 'inv_2' }]
        });
        await vi.waitFor(() => expect(dialog.bundles.map((item) => item.id)).toEqual(['inv_1', 'inv_2']));
        actions.applyNotice({ t: 'notice', seq: 3, kind: 'freeStoreItems', items: [{ id: 'prod_1' }] });
        await vi.waitFor(() => expect(upstream.notificationStore.freeStoreItemDialog.visible).toBe(true));
        expect(upstream.notificationStore.freeStoreItemDialog.listings).toEqual([{ id: 'prod_1' }]);
    });

    it("delivers a pipeline frame to upstream's socket", () => {
        const { actions, standIn } = build();
        actions.applyVrcFrame('{"type":"friend-online"}');
        expect(standIn.deliver).toHaveBeenCalledWith('{"type":"friend-online"}');
    });

    it("drives upstream's pipeline indicator", async () => {
        const { actions } = build();
        actions.setPipelineConnected(true);
        await vi.waitFor(() => expect(upstream.wsState.connected).toBe(true));
        actions.setPipelineConnected(false);
        await vi.waitFor(() => expect(upstream.wsState.connected).toBe(false));
    });

    it('applies a config message as a set or a remove, with its version', () => {
        const { actions } = build();
        actions.applyConfig({ t: 'config', seq: 1, key: 'a', value: 2, removed: false, version: 3, by: null } as any);
        actions.applyConfig({ t: 'config', seq: 2, key: 'b', removed: true, version: 4, by: null } as any);
        expect(upstream.handleConfigFrame.mock.calls).toEqual([
            [{ key: 'a', method: 'set', value: 2, version: 3 }],
            [{ key: 'b', method: 'remove', version: 4 }]
        ]);
    });

    it('hands observed group instances to the group coordinator, only while signed in', async () => {
        const { actions } = build();
        const items = [{ instances: [{ instanceId: 'wrld_1:1' }] }];
        actions.applyObserved({ t: 'observed', seq: 1, kind: 'groupInstances', items, by: null } as any);
        await vi.waitFor(() => expect(upstream.handleGroupUserInstances).toHaveBeenCalledWith({ json: items[0] }));
        upstream.watchState.isLoggedIn = false;
        actions.applyObserved({ t: 'observed', seq: 2, kind: 'groupInstances', items, by: null } as any);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(upstream.handleGroupUserInstances).toHaveBeenCalledTimes(1);
    });

    it('reports signed-in state, toasts, a protocol mismatch and an ended session', () => {
        const { actions, onProtocolMismatch, onSessionEnded } = build();
        expect(actions.isSignedIn()).toBe(true);
        actions.toast('warning', 'careful');
        expect(upstream.toast.warning).toHaveBeenCalledWith('careful');
        actions.onProtocolMismatch(null);
        expect(onProtocolMismatch).toHaveBeenCalledWith(null);
        actions.onSessionEnded();
        expect(onSessionEnded).toHaveBeenCalled();
    });
});

describe('resync actions', () => {
    it("runs upstream's friends-list flow with its logout branch off, and puts the setting back", async () => {
        const { actions } = build();
        AppDebug.dontLogMeOut = false;
        upstream.runInitFriendsListFlow.mockImplementationOnce(async () => {
            expect(AppDebug.dontLogMeOut).toBe(true);
            throw new Error('friends request failed');
        });
        await expect(actions.runInitFriendsListFlow()).rejects.toThrow('friends request failed');
        expect(AppDebug.dontLogMeOut).toBe(false);
        expect(upstream.runInitFriendsListFlow).toHaveBeenCalledWith(upstream.t);
    });

    it("runs the flow's later steps for the desktop form, with the online-since seeding", async () => {
        const { actions } = build();
        await actions.runFriendsListLaterSteps();
        expect(upstream.syncFriendSearchIndex.mock.calls).toEqual([[{ id: 'usr_a' }], [{ id: 'usr_b' }]]);
        expect(upstream.tryApplyFriendOrder).toHaveBeenCalledOnce();
        expect(upstream.getAllUserStats).toHaveBeenCalledOnce();
        expect(upstream.seedFriendOnlineSince).toHaveBeenCalledWith(upstream.friendStore);
    });

    it('a browser never has a game running, and reads "friends loaded" from upstream', async () => {
        const { actions } = build();
        expect(await actions.isGameRunning()).toBe(false);
        upstream.watchState.isFriendsLoaded = false;
        expect(actions.isFriendsLoaded()).toBe(false);
    });

    // The epoch tells the config shim whether the server restarted, when its snapshot replaces the cached one.
    it('re-reads the settings with the epoch, and lets a failure fail the resync', async () => {
        const { actions } = build();
        await actions.rereadConfig('epoch-1');
        expect(upstream.revalidateConfigCache).toHaveBeenCalledExactlyOnceWith('epoch-1');
        upstream.revalidateConfigCache.mockRejectedValueOnce(new Error('offline'));
        await expect(actions.rereadConfig('epoch-1')).rejects.toThrow('offline');
    });

    it('loads the group instances, and logs rather than fails when they cannot be had', async () => {
        const { actions } = build();
        await actions.loadGroupInstances();
        expect(upstream.handleGroupUserInstances).toHaveBeenCalledWith({ json: { instances: [] } });
        upstream.getUsersGroupInstances.mockRejectedValueOnce(new Error('500'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await actions.loadGroupInstances();
        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });
});

describe('pipeline token', () => {
    it('is answered locally, with no RPC', async () => {
        expect(await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/auth', method: 'GET' })).toEqual({
            Item1: 200,
            Item2: '{"ok":true,"token":"headless"}'
        });
        expect(upstream.rpcCall).not.toHaveBeenCalled();
    });

    it("matches the endpoint's own /auth, with a trailing slash or a query", async () => {
        for (const url of ['https://api.vrchat.cloud/api/1/auth/', 'https://api.vrchat.cloud/api/1/auth?x=1']) {
            expect((await webApiTarget.Execute({ url })).Item1).toBe(200);
        }
        expect(upstream.rpcCall).not.toHaveBeenCalled();
    });

    it('leaves every other request to the server', async () => {
        upstream.rpcCall.mockResolvedValue({ Item1: 200, Item2: '{}' });
        await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/auth/user', method: 'GET' });
        await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/auth', method: 'POST' });
        await webApiTarget.Execute({ url: 'https://elsewhere.example/auth', method: 'GET' });
        await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/users/auth', method: 'GET' });
        await webApiTarget.Execute({ url: 'not a url', method: 'GET' });
        expect(upstream.rpcCall).toHaveBeenCalledTimes(5);
    });

    it('works where URL.parse does not exist', async () => {
        const parse: unknown = Reflect.get(URL, 'parse');
        // Safari before 18 and Chrome or Firefox before 126.
        (URL as any).parse = undefined;
        try {
            expect(
                (await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/auth', method: 'GET' })).Item1
            ).toBe(200);
        } finally {
            Reflect.set(URL, 'parse', parse);
        }
    });
});

describe('resync actions on upstream', () => {
    it("reloads the user, friends, friend log and notifications through upstream's loaders", async () => {
        const initFriendLogHistoryTable = vi.fn(async () => {});
        const initNotifications = vi.fn(async () => {});
        Object.assign(upstream.friendStore, { initFriendLogHistoryTable });
        Object.assign(upstream.notificationStore, { initNotifications });
        const { actions } = build();
        await actions.reloadCurrentUser();
        await actions.refreshFriends();
        await actions.initFriendLogHistoryTable();
        await actions.initNotifications();
        expect(upstream.getCurrentUser).toHaveBeenCalledOnce();
        expect(upstream.refreshFriends).toHaveBeenCalledOnce();
        expect(initFriendLogHistoryTable).toHaveBeenCalledOnce();
        expect(initNotifications).toHaveBeenCalledOnce();
    });
});
