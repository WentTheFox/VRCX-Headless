/**
 * The web client's link actions (`client-web/shims/link-actions.ts`): each
 * calls the upstream function it stands for, with upstream mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
    watchState: { isLoggedIn: true, isFriendsLoaded: true },
    wsState: { connected: false },
    handleGroupUserInstances: vi.fn(),
    getUsersGroupInstances: vi.fn(async () => ({ json: { instances: [] } })),
    refreshNotifications: vi.fn(),
    refreshFriends: vi.fn(async () => {}),
    handleConfigFrame: vi.fn(),
    revalidateConfigCache: vi.fn(async () => []),
    toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
    rpcCall: vi.fn()
}));

vi.mock('../../../vrcx/src/services/watchState.js', () => ({ watchState: upstream.watchState }));
vi.mock('../../../vrcx/src/services/websocket.js', () => ({ wsState: upstream.wsState }));
vi.mock('../../../vrcx/src/coordinators/groupCoordinator.js', () => ({
    handleGroupUserInstances: upstream.handleGroupUserInstances,
    applyGroup: vi.fn(),
    handleGroupList: vi.fn()
}));
vi.mock('../../../vrcx/src/coordinators/userCoordinator.js', () => ({
    applyUser: vi.fn(),
    applyCurrentUser: vi.fn(),
    applyPublicProfile: vi.fn()
}));
vi.mock('../../../vrcx/src/stores/user.js', () => ({ useUserStore: () => ({ currentUser: { id: 'usr_me' } }) }));
vi.mock('../../../vrcx/src/api/index.ts', () => ({
    groupRequest: { getUsersGroupInstances: upstream.getUsersGroupInstances }
}));
vi.mock('../../../vrcx/src/stores/notification/index.js', () => ({
    useNotificationStore: () => ({ refreshNotifications: upstream.refreshNotifications })
}));
vi.mock('../../../vrcx/src/stores/friend.js', () => ({
    useFriendStore: () => ({ refreshFriends: upstream.refreshFriends })
}));
vi.mock('../../../client-web/shims/config-sync.ts', () => ({
    handleConfigFrame: upstream.handleConfigFrame,
    revalidateConfigCache: upstream.revalidateConfigCache
}));
vi.mock('vue-sonner', () => ({ toast: upstream.toast }));
vi.mock('../../../client-web/shims/rpc-client.ts', () => ({ rpcCall: upstream.rpcCall, clientId: 'web-client-0001' }));

const { buildWebLinkActions, interimCatchUp } = await import('../../../client-web/shims/link-actions.ts');
const { webApiTarget } = await import('../../../client-web/shims/webapi-target.ts');

function build() {
    const standIn = { deliver: vi.fn() } as any;
    const onProtocolMismatch = vi.fn();
    const onSessionEnded = vi.fn();
    const rowRouter = { applyRow: vi.fn(), applyChanged: vi.fn() };
    const actions = buildWebLinkActions({ standIn, onProtocolMismatch, onSessionEnded, rowRouter });
    return { actions, standIn, onProtocolMismatch, onSessionEnded, rowRouter };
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

describe('interim catch-up', () => {
    it("refreshes notifications, friends and group instances, as upstream's loop does", async () => {
        await interimCatchUp();
        expect(upstream.refreshNotifications).toHaveBeenCalledOnce();
        expect(upstream.refreshFriends).toHaveBeenCalledOnce();
        expect(upstream.getUsersGroupInstances).toHaveBeenCalledOnce();
        expect(upstream.handleGroupUserInstances).toHaveBeenCalledWith({ json: { instances: [] } });
        expect(upstream.revalidateConfigCache).toHaveBeenCalledOnce();
    });

    it('does nothing while signed out, or before the friends list has loaded', async () => {
        upstream.watchState.isLoggedIn = false;
        await interimCatchUp();
        upstream.watchState.isLoggedIn = true;
        upstream.watchState.isFriendsLoaded = false;
        await interimCatchUp();
        expect(upstream.refreshNotifications).not.toHaveBeenCalled();
        expect(upstream.refreshFriends).not.toHaveBeenCalled();
        expect(upstream.getUsersGroupInstances).not.toHaveBeenCalled();
        // Settings are read again even then: the sign-in does not reload them.
        expect(upstream.revalidateConfigCache).toHaveBeenCalledTimes(2);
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
