/**
 * REST observation: which VRChat answers the server follows, and that it
 * applies only those a client fetched, never its own a second time.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runAsCatchUp } from '../src/ingest/catch-up-scope.ts';
import type { RestApplyFunctions } from '../src/ingest/rest-apply.ts';
import { classifyResponse, installRestObserver, observeResponse } from '../src/ingest/rest-observer.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';

const API = 'https://api.vrchat.cloud/api/1';
const ME = 'usr_00000000-0000-4000-8000-00000000000a';
const OTHER = 'usr_00000000-0000-4000-8000-00000000000b';
const GROUP = 'grp_00000000-0000-4000-8000-00000000000c';
const AVATAR = 'avtr_00000000-0000-4000-8000-00000000000d';

let savedDebug: unknown;
beforeAll(() => {
    savedDebug = globalThis.$debug;
    globalThis.$debug = { endpointDomain: API };
});
afterAll(() => {
    globalThis.$debug = savedDebug;
});

function classify(method: string, route: string, { status = 200, stayedOnOrigin = true, currentUserId = ME } = {}) {
    return classifyResponse({ method, finalUrl: `${API}/${route}`, status, stayedOnOrigin, currentUserId });
}

describe('classifyResponse', () => {
    it.each([
        ['GET', `users/${OTHER}`, 'user'],
        ['GET', 'auth/user/friends?offset=0&n=50&offline=false', 'user'],
        ['GET', 'users?n=10&offset=0&search=someone', 'user'],
        ['GET', 'auth/user', 'currentUser'],
        ['POST', `users/${ME}/addTags`, 'currentUser'],
        ['POST', `users/${ME}/removeTags`, 'currentUser'],
        ['PUT', `users/${ME}`, 'currentUser'],
        ['PUT', `avatars/${AVATAR}/select`, 'currentUser'],
        ['PUT', `avatars/${AVATAR}/selectfallback`, 'currentUser'],
        ['GET', `profile/${OTHER}`, 'publicProfile'],
        ['GET', `groups/${GROUP}?includeRoles=true`, 'group'],
        ['GET', `users/${ME}/groups`, 'groupList'],
        ['GET', 'auth/user/notifications?n=100&offset=0', 'notification'],
        ['GET', 'auth/user/notifications?type=friendRequest&hidden=true&n=100&offset=0', 'hiddenFriendRequest'],
        ['GET', 'notifications?n=100&offset=0', 'notificationV2'],
        ['GET', `users/${ME}/instances/groups`, 'groupInstances'],
        ['POST', 'favorites', 'favourites'],
        ['DELETE', 'favorites/fvrt_00000000-0000-4000-8000-000000000001', 'favourites'],
        ['PUT', `favorite/group/friend/group_1/${ME}`, 'favourites'],
        ['DELETE', `favorite/group/world/worlds1/${ME}`, 'favourites']
    ])('%s %s is %s', (method, route, kind) => {
        expect(classify(method, route)).toBe(kind);
    });

    it('tells hidden friend requests from ordinary notifications by the query alone', () => {
        expect(classify('GET', 'auth/user/notifications?type=friendRequest')).toBe('notification');
        expect(classify('GET', 'auth/user/notifications?hidden=true')).toBe('notification');
        expect(classify('GET', 'auth/user/notifications?hidden=true&type=friendRequest')).toBe('hiddenFriendRequest');
    });

    it("does not follow another user's group list or group instances, or any list while the server is signed out", () => {
        expect(classify('GET', `users/${OTHER}/groups`)).toBeNull();
        expect(classify('GET', `users/${OTHER}/instances/groups`)).toBeNull();
        expect(classify('GET', `users/${ME}/instances/groups`, { currentUserId: null })).toBeNull();
        expect(classify('GET', `users/${ME}/groups`, { currentUserId: null })).toBeNull();
        expect(classify('PUT', `users/${OTHER}`)).toBeNull();
    });

    it('does not follow other routes, methods or sub-resources', () => {
        expect(classify('GET', `users/${OTHER}/feedback`)).toBeNull();
        expect(classify('GET', `groups/${GROUP}/members`)).toBeNull();
        expect(classify('DELETE', `users/${OTHER}`)).toBeNull();
        expect(classify('GET', `worlds/wrld_00000000-0000-4000-8000-000000000001`)).toBeNull();
        expect(classify('POST', 'auth/user/notifications')).toBeNull();
    });

    it('follows only successful answers', () => {
        expect(classify('GET', `users/${OTHER}`, { status: 404 })).toBeNull();
        expect(classify('GET', `users/${OTHER}`, { status: 429 })).toBeNull();
        expect(classify('GET', `users/${OTHER}`, { status: 302 })).toBeNull();
        expect(classify('GET', `users/${OTHER}`, { status: 204 })).toBe('user');
    });

    it("follows only VRChat's own answers", () => {
        const elsewhere = { method: 'GET', status: 200, stayedOnOrigin: true, currentUserId: ME };
        expect(classifyResponse({ ...elsewhere, finalUrl: `https://evil.invalid/api/1/users/${OTHER}` })).toBeNull();
        // Redirected off the origin and back: the other host chose what came back.
        expect(classify('GET', `users/${OTHER}`, { stayedOnOrigin: false })).toBeNull();
        // The right origin, outside the API's path.
        expect(classifyResponse({ ...elsewhere, finalUrl: `https://api.vrchat.cloud/users/${OTHER}` })).toBeNull();
    });
});

function recordingFunctions() {
    return {
        applyUser: vi.fn(),
        applyCurrentUser: vi.fn(),
        applyPublicProfile: vi.fn(),
        applyGroup: vi.fn(),
        handleGroupList: vi.fn(),
        handleNotification: vi.fn(),
        handleNotificationV2: vi.fn(),
        logPendingFriendRequestImport: vi.fn()
    } satisfies Record<keyof RestApplyFunctions, unknown>;
}

describe('observeResponse', () => {
    let fns: ReturnType<typeof recordingFunctions>;
    let onFavouritesChanged: ReturnType<typeof vi.fn<() => void>>;
    let uninstall: () => void;
    const user = { id: OTHER, displayName: 'Other', status: 'active' };
    const ok = (body: unknown) => ({ Item1: 200, Item2: JSON.stringify(body) });

    beforeEach(() => {
        fns = recordingFunctions();
        onFavouritesChanged = vi.fn<() => void>();
        uninstall = installRestObserver({
            currentUserId: () => ME,
            apply: fns,
            onFavouritesChanged
        });
    });
    afterEach(() => uninstall());
    const applied = () => new Promise((resolve) => setImmediate(resolve));

    it("applies a client's answer on the server after the reply, and returns what it carried", async () => {
        const observed = runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `${API}/users/${OTHER}`, ok(user), true)
        );
        expect(observed?.kind).toBe('user');
        expect(observed?.items).toEqual([expect.objectContaining(user)]);
        expect(fns.applyUser).not.toHaveBeenCalled();
        await applied();
        expect(fns.applyUser).toHaveBeenCalledTimes(1);
        expect(fns.applyUser.mock.calls[0][0]).toMatchObject(user);
    });

    it("does not apply the server's own answer again", async () => {
        const observed = observeResponse({ method: 'GET' }, `${API}/users/${OTHER}`, ok(user), true);
        expect(observed?.kind).toBe('user');
        await applied();
        expect(fns.applyUser).not.toHaveBeenCalled();
    });

    it("does not apply a client's answer the server's own call shared", async () => {
        let serverJoined = false;
        const observed = runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `${API}/users/${OTHER}`, ok(user), true, {
                serverApplies: () => serverJoined
            })
        );
        expect(observed?.kind).toBe('user');
        serverJoined = true;
        await applied();
        expect(fns.applyUser).not.toHaveBeenCalled();
    });

    it('applies a current user only when it is the signed-in user', async () => {
        runAsRpcClient('desk-0001', () => {
            observeResponse({ method: 'GET' }, `${API}/auth/user`, ok({ id: OTHER }), true);
            observeResponse({ method: 'GET' }, `${API}/auth/user`, ok({ requiresTwoFactorAuth: ['totp'] }), true);
        });
        await applied();
        expect(fns.applyCurrentUser).not.toHaveBeenCalled();
        runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `${API}/auth/user`, ok({ id: ME, displayName: 'Me' }), true)
        );
        await applied();
        expect(fns.applyCurrentUser).toHaveBeenCalledTimes(1);
    });

    it("reloads favourites after a client's change, as no object", () => {
        const observed = runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'PUT' }, `${API}/favorite/group/friend/group_1/${ME}`, ok({}), true)
        );
        expect(observed).toBeNull();
        expect(onFavouritesChanged).toHaveBeenCalledTimes(1);
        observeResponse({ method: 'POST' }, `${API}/favorites`, ok({}), true);
        expect(onFavouritesChanged).toHaveBeenCalledTimes(1);
    });

    it('ignores what it cannot read, and an answer that does not fit its kind', async () => {
        runAsRpcClient('desk-0001', () => {
            expect(
                observeResponse({ method: 'GET' }, `${API}/users/${OTHER}`, { Item1: 200, Item2: 'nope' }, true)
            ).toBeNull();
            expect(observeResponse({ method: 'GET' }, `${API}/auth/user/friends`, ok({ id: OTHER }), true)).toBeNull();
            expect(observeResponse({ method: 'GET' }, `${API}/auth/user/notifications`, ok([]), true)).toBeNull();
        });
        await applied();
        expect(fns.applyUser).not.toHaveBeenCalled();
    });

    it('applies nothing from another host', async () => {
        const observed = runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `https://evil.invalid/api/1/users/${OTHER}`, ok(user), true)
        );
        expect(observed).toBeNull();
        await applied();
        expect(fns.applyUser).not.toHaveBeenCalled();
    });

    it("keeps a failing apply from reaching the client's answer", async () => {
        fns.applyUser.mockImplementation(() => {
            throw new Error('store broke');
        });
        const observed = runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `${API}/users/${OTHER}`, ok(user), true)
        );
        expect(observed?.kind).toBe('user');
        await applied();
        expect(fns.applyUser).toHaveBeenCalledTimes(1);
    });
});

describe('observeResponse publishing', () => {
    let published: any[];
    let uninstall: () => void;
    const ok = (body: unknown) => ({ Item1: 200, Item2: JSON.stringify(body) });

    beforeEach(() => {
        published = [];
        uninstall = installRestObserver({ currentUserId: () => ME, publish: (message) => published.push(message) });
    });
    afterEach(() => uninstall());

    it("publishes a client's answer by that client, and the server's by no one", () => {
        runAsRpcClient('desk-0001', () =>
            observeResponse({ method: 'GET' }, `${API}/groups/${GROUP}`, ok({ id: GROUP }), true)
        );
        observeResponse({ method: 'GET' }, `${API}/users/${ME}/instances/groups`, ok({ instances: [] }), true);
        expect(published).toEqual([
            { t: 'observed', kind: 'group', items: [{ id: GROUP }], by: 'desk-0001' },
            { t: 'observed', kind: 'groupInstances', items: [{ instances: [] }], by: null }
        ]);
    });

    it('tags what the catch-up fetched', () => {
        runAsCatchUp(() =>
            observeResponse({ method: 'GET' }, `${API}/auth/user/notifications`, ok([{ id: 'not_1' }]), true)
        );
        expect(published).toEqual([
            { t: 'observed', kind: 'notification', items: [{ id: 'not_1' }], by: null, catchUp: true }
        ]);
    });

    it('publishes nothing for an answer it does not follow, or a favourites change', () => {
        observeResponse({ method: 'GET' }, `${API}/users/${OTHER}/groups`, ok([]), true);
        observeResponse({ method: 'POST' }, `${API}/favorites`, ok({}), true);
        expect(published).toEqual([]);
    });
});
