/**
 * The commit gate: the server is the one writer of every row a VRChat event
 * causes, and clients learn of rows, observed objects and changed sets over
 * the sync channel instead of writing them again. Two clients watch each
 * event, scripted ones where a scenario needs the sync channel's messages and
 * headless ones where it needs what upstream's stores do with them, and the
 * fake's request log shows what reached VRChat.
 *
 * Every step that needs the sync channel goes through the scripted client's
 * `sync()`, which throws until the server has one, so these fail fast until
 * the gate is built.
 */
import { expect } from 'vitest';

import {
    CALLER_RECORDER,
    currentUserBody,
    fakeFriend,
    readCallerRecord,
    waitFor,
    type FakeFriend,
    type FakeVRChat,
    type ScriptedClient,
    type ServerUnderTest
} from '../harness/index.ts';
import { DEFAULT_ACCOUNT } from '../harness/fake-vrchat.ts';
import { scenario } from './scenario.ts';
import {
    countRows,
    queryDatabase,
    scenarioServer,
    seedUserProfile,
    settle,
    syncWhenReady,
    userTable,
    waitForSignedIn
} from './setup.ts';

const FRIENDS = [1, 2, 3, 4].map((n) => fakeFriend(n, { location: `wrld_00000000-0000-4000-8000-00000000000${n}:1` }));
const [ALICE, BOB, CAROL, DAVE] = FRIENDS;
const WORLD = 'wrld_00000000-0000-4000-8000-0000000000a1';

const world = scenarioServer({
    fake: {
        friends: FRIENDS,
        routes: { [`GET /worlds/${WORLD}`]: { body: { id: WORLD, name: 'Fixture World', authorId: '', tags: [] } } }
    },
    preloads: [CALLER_RECORDER]
});

/** The pipeline frame VRChat sends when a friend moves. */
function friendLocation(friend: FakeFriend, location: string) {
    return {
        type: 'friend-location',
        content: {
            userId: friend.id,
            location,
            worldId: location.split(':')[0],
            travelingToLocation: '',
            user: { ...friend, location }
        }
    };
}

/**
 * Puts the signed-in account in a public instance, as VRChat's pipeline tells
 * the server, and answers the invite and the hide that follow: auto-accept
 * answers an invite request only from an instance the account can invite
 * into, and the account starts offline.
 */
function inviteFrom(fake: FakeVRChat, friend: FakeFriend, notificationId: string) {
    fake.setRoute(`POST /invite/${friend.id}`, { body: {} });
    fake.setRoute(`PUT /auth/user/notifications/${notificationId}/hide`, { body: {} });
    fake.pushFrame({
        type: 'user-location',
        content: { userId: DEFAULT_ACCOUNT.id, location: `${WORLD}:1`, travelingToLocation: '' }
    });
    fake.pushFrame(inviteRequest(friend, notificationId));
}

function rowsFor(server: ServerUnderTest, fake: FakeVRChat, table: string, userId: string): number {
    return countRows(server, `SELECT 1 FROM ${userTable(fake, table)} WHERE user_id = '${userId}'`);
}

/** `row` messages a client received that carry a row about `userId`. */
function rowMessagesAbout(messages: { t: string; rows?: unknown[] }[], userId: string): number {
    return messages.filter((message) => message.t === 'row' && JSON.stringify(message.rows ?? []).includes(userId))
        .length;
}

async function signedInClients(server: ServerUnderTest, count: number): Promise<ScriptedClient[]> {
    const clients = await Promise.all(Array.from({ length: count }, () => world.client(server)));
    await waitForSignedIn(clients[0]);
    return clients;
}

/**
 * Waits for something the server does only with a setting's new value: a
 * client's change must reach the server's own stores, not only other
 * clients. A server that sent VRChat nothing but reads is named as such.
 */
async function untilServerActsOnSetting(fake: FakeVRChat, mark: number, acted: () => boolean) {
    try {
        await waitFor(acted, 30_000);
    } catch (err) {
        if (fake.requests.slice(mark).every((r) => r.method === 'GET' || r.method === 'UPGRADE')) {
            throw new Error('The server did not apply the setting a client changed', { cause: err });
        }
        throw err;
    }
}

function inviteRequest(friend: FakeFriend, id: string) {
    return {
        type: 'notification',
        content: {
            id,
            type: 'requestInvite',
            senderUserId: friend.id,
            senderUsername: friend.displayName,
            receiverUserId: '',
            message: '',
            details: {},
            seen: false,
            created_at: new Date().toISOString()
        }
    };
}

scenario('S1', "A friend's location changes with two clients connected, and again with none", async () => {
    const { server, fake } = await world.get();
    const clients = await signedInClients(server, 2);
    const streams = await Promise.all(clients.map((client) => client.sync()));
    const before = rowsFor(server, fake, 'feed_gps', ALICE.id);

    // The fake's REST answers follow the frames, as VRChat's do, so a later sign-in sees no change.
    fake.updateFriend(ALICE.id, { location: `${WORLD}:100` });
    fake.pushFrame(friendLocation(ALICE, `${WORLD}:100`));
    await waitFor(() => rowsFor(server, fake, 'feed_gps', ALICE.id) === before + 1, 30_000);
    for (const stream of streams) {
        await stream.waitForMessage('row', (message) => JSON.stringify(message.rows).includes(ALICE.id));
    }
    await settle();
    expect(rowsFor(server, fake, 'feed_gps', ALICE.id)).toBe(before + 1);
    for (const stream of streams) {
        expect(rowMessagesAbout(stream.messages, ALICE.id)).toBe(1);
        await stream.close();
    }

    fake.updateFriend(ALICE.id, { location: `${WORLD}:200` });
    fake.pushFrame(friendLocation(ALICE, `${WORLD}:200`));
    await waitFor(() => rowsFor(server, fake, 'feed_gps', ALICE.id) === before + 2, 30_000);
    await settle();
    expect(rowsFor(server, fake, 'feed_gps', ALICE.id)).toBe(before + 2);
});

scenario('S2', 'A client is offline while three friends change state, then reconnects and resyncs', async () => {
    const { server, fake } = await world.get();
    const [probe] = await signedInClients(server, 1);
    // The client comes back through the sync channel's resync.
    await (await probe.sync()).close();
    const first = await world.headless(server);
    await first.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    await first.stop();

    // The fake's REST answers change with the frames, as VRChat's do: the client's
    // sign-in fetches the friends list, and the server applies what it fetched.
    const bobWas = { state: BOB.state, location: BOB.location };
    const carolWas = CAROL.location;
    fake.updateFriend(BOB.id, { state: 'offline', location: 'offline' });
    fake.pushFrame({ type: 'friend-offline', content: { userId: BOB.id, platform: '' } });
    fake.updateFriend(CAROL.id, { location: `${WORLD}:300` });
    fake.pushFrame(friendLocation(CAROL, `${WORLD}:300`));
    fake.updateFriend(DAVE.id, { status: 'busy', statusDescription: 'fixture status' });
    fake.pushFrame({ type: 'friend-update', content: { userId: DAVE.id, user: fake.friends[3] } });
    await settle(2_000);
    const tables = ['feed_gps', 'feed_online_offline', 'feed_status'];
    const total = () =>
        tables.reduce((sum, table) => sum + countRows(server, `SELECT 1 FROM ${userTable(fake, table)}`), 0);
    const before = total();

    const again = await world.headless(server);
    await again.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    await settle(3_000);
    expect(total()).toBe(before);
    const alerts = (await again.getRecords()).filter(
        (record) => record.kind === 'noty' && [BOB, CAROL, DAVE].some((f) => record.text?.includes(f.displayName))
    );
    expect(alerts).toEqual([]);

    // Bob and Carol back where the scenarios after this one expect them.
    fake.updateFriend(BOB.id, bobWas);
    fake.pushFrame({ type: 'friend-online', content: { userId: BOB.id, platform: '', user: { ...BOB } } });
    fake.updateFriend(CAROL.id, { location: carolWas });
    fake.pushFrame(friendLocation(CAROL, carolWas));
    await settle(2_000);
});

scenario('S3', 'A client calls an event method over RPC', async () => {
    const { server, fake } = await world.get();
    const [client] = await signedInClients(server, 1);
    // Event methods are refused once clients learn of rows over the sync channel instead of writing them.
    await (await client.sync()).close();
    const before = rowsFor(server, fake, 'feed_gps', DAVE.id);
    const call = client.rpc('db', 'addGPSToDatabase', [
        {
            created_at: new Date().toJSON(),
            userId: DAVE.id,
            displayName: DAVE.displayName,
            location: `${WORLD}:1`,
            worldName: 'Fixture World',
            previousLocation: '',
            time: 0,
            groupName: ''
        }
    ]);
    // Accepted and written would be a server that does not refuse event methods.
    const written = await call.then(
        () => rowsFor(server, fake, 'feed_gps', DAVE.id) === before + 1,
        () => false
    );
    if (written) {
        throw new Error('The server wrote a row for an event method a client called over RPC');
    }
    await expect(call).rejects.toThrow(/addGPSToDatabase/);
    expect(rowsFor(server, fake, 'feed_gps', DAVE.id)).toBe(before);
});

scenario('S4', 'A client fetches a user whose status changed', async () => {
    const { server, fake } = await world.get();
    const [fetcher, watcher] = await signedInClients(server, 2);
    const stream = await watcher.sync();
    const before = rowsFor(server, fake, 'feed_status', ALICE.id);
    fake.updateFriend(ALICE.id, { status: 'ask me', statusDescription: 'fixture S4' });

    const reply = await fetcher.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/users/${ALICE.id}`, method: 'GET' }]);
    expect(reply.Item1).toBe(200);
    await stream.waitForObserved('user', (m) => m.kind === 'user' && JSON.stringify(m.items).includes(ALICE.id));
    await waitFor(() => rowsFor(server, fake, 'feed_status', ALICE.id) === before + 1, 30_000);
    await settle();
    expect(rowsFor(server, fake, 'feed_status', ALICE.id)).toBe(before + 1);
});

scenario('S5', 'An invite request arrives with auto-accept on and two clients connected', async () => {
    const { server, fake } = await world.get();
    const [setter] = await signedInClients(server, 1);
    await setter.sync();
    await setter.rpc('config', 'setString', ['VRCX_autoAcceptInviteRequests', 'All']);
    const clients = [await world.headless(server), await world.headless(server)];
    for (const client of clients) {
        await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    }
    const mark = fake.requests.length;
    inviteFrom(fake, BOB, 'not_00000000-0000-4000-8000-0000000000s5');

    const sent = () =>
        fake.requests.slice(mark).filter((r) => r.method !== 'GET' && r.path.includes(`/invite/${BOB.id}`));
    const hidden = () => fake.requests.slice(mark).filter((r) => r.method !== 'GET' && r.path.includes('/hide'));
    await untilServerActsOnSetting(fake, mark, () => sent().length > 0 && hidden().length > 0);
    await settle(2_000);
    expect(sent()).toHaveLength(1);
    expect(hidden()).toHaveLength(1);
    // Each client shows the server's toast once: its text is the toast's message.
    for (const client of clients) {
        const toasts = (await client.getRecords()).filter(
            (record) => record.kind === 'toast' && record.title?.startsWith('Auto invite sent to')
        );
        expect(toasts).toHaveLength(1);
    }
});

scenario('S6', 'A setting that drives server behaviour is changed in a client', async () => {
    const { server, fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    // Its own starting value, whatever an earlier scenario left: the change below is a real one.
    await watcher.rpc('config', 'setString', ['VRCX_autoAcceptInviteRequests', 'Off']);
    const stream = await watcher.sync();
    const client = await world.headless(server);
    await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    expect(await client.getState('stores.generalSettings.autoAcceptInviteRequests')).toBe('Off');

    // The one RPC that writes it, published once, with no restart of the server.
    await client.callAction('generalSettings', 'setAutoAcceptInviteRequests', ['All']);
    await stream.waitForMessage('config', (m) => m.key === 'VRCX_autoAcceptInviteRequests' && m.value === 'All');
    expect(stream.messages.filter((m) => m.t === 'config' && m.key === 'VRCX_autoAcceptInviteRequests')).toHaveLength(
        1
    );

    // The server's store has it: its side effect, accepting an invite request, runs once on the server.
    // Whether a client answers it too is S5's question.
    const mark = server.logs().length;
    inviteFrom(fake, CAROL, 'not_00000000-0000-4000-8000-0000000000s6');
    const sentByServer = () =>
        readCallerRecord(server.logs().slice(mark)).filter(
            (entry) => entry.caller === 'server' && entry.method === 'POST' && entry.url.includes(`/invite/${CAROL.id}`)
        );
    await waitFor(() => sentByServer().length > 0, 30_000);
    await settle(2_000);
    expect(sentByServer()).toHaveLength(1);
});

scenario('S15', 'A table lookup and a row push are forced into each order', async () => {
    const { server, fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    const stream = await watcher.sync();
    const app = await world.headless(server);
    // Loaded and quiet, so the only lookup held below is the scenario's own, not the sign-in's.
    await app.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    await settle(3_000);
    const inTable = async (location: string) =>
        ((await app.getState('stores.feed.feedTableData')) as { location?: string }[]).filter(
            (row) => row.location === location
        ).length;

    // The lookup's reply is computed before the push and reaches the table after it. The sign-in may
    // still be loading the table too, so wait for the action's own lookup: one more than were held.
    const first = `${WORLD}:400`;
    await app.holdRpc('lookupFeedDatabase');
    const heldBefore = await app.heldRpc('lookupFeedDatabase');
    const lookup = app.callAction('feed', 'feedTableLookup');
    await waitFor(async () => (await app.heldRpc('lookupFeedDatabase')) > heldBefore, 30_000);
    fake.pushFrame(friendLocation(BOB, first));
    await stream.waitForMessage('row', (m) => JSON.stringify(m.rows).includes(first), 30_000);
    await settle(1_000);
    await app.releaseRpc('lookupFeedDatabase');
    await lookup;
    await settle(1_000);
    expect(await inTable(first)).toBe(1);

    // The push reaches the table first, and the lookup's reply, computed after it, carries the row again.
    const second = `${WORLD}:401`;
    fake.pushFrame(friendLocation(BOB, second));
    await stream.waitForMessage('row', (m) => JSON.stringify(m.rows).includes(second), 30_000);
    await app.waitForState('stores.feed.feedTableData', (rows: any[]) => rows.some((r) => r.location === second));
    await app.holdRpc('lookupFeedDatabase');
    const heldAgain = await app.heldRpc('lookupFeedDatabase');
    const again = app.callAction('feed', 'feedTableLookup');
    await waitFor(async () => (await app.heldRpc('lookupFeedDatabase')) > heldAgain, 30_000);
    await app.releaseRpc('lookupFeedDatabase');
    await again;
    await settle(1_000);
    expect(await inTable(second)).toBe(1);
});

scenario('S16', 'The fake adds a friend', async () => {
    const { server, fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    const stream = await watcher.sync();
    const clients = [await world.headless(server), await world.headless(server)];
    for (const client of clients) {
        await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    }
    const newFriend = fakeFriend(16);
    fake.addFriend(newFriend);
    fake.pushFrame({ type: 'friend-add', content: { userId: newFriend.id, user: newFriend } });

    const friendLogRows = () =>
        countRows(server, `SELECT 1 FROM ${userTable(fake, 'friend_log_history')} WHERE user_id = '${newFriend.id}'`);
    await waitFor(() => friendLogRows() >= 1, 30_000);
    await stream.waitForMessage('changed', (m) => m.set === 'friendLog');
    await settle(2_000);
    expect(friendLogRows()).toBe(1);
    for (const client of clients) {
        await client.waitForState(
            'stores.friend.friendLogTable.data',
            (table: any) =>
                Array.isArray(table) && table.filter((row: any) => row.userId === newFriend.id).length === 1,
            30_000
        );
    }
});

scenario('S34', 'Clients change the same whole-value setting from stale copies', async () => {
    const { server } = await world.get();
    const [a, b, c, d] = await signedInClients(server, 4);
    const key = 'VRCX_autoStateChangeGroups';
    const stream = await a.sync();
    // Each client's base is the version its read reply gave it.
    const readA = await a.rpc('config', 'getString', [key, '[]']);
    const readB = await b.rpc('config', 'getString', [key, '[]']);
    expect(readA).toMatchObject({ version: expect.any(Number) });
    // A value no earlier run left stored, so A's write is a real change.
    const written = JSON.stringify([`grp_s34_${Date.now()}`]);
    const accepted = await a.rpc('config', 'setString', [key, written], { base: readA.version });
    expect(accepted).toEqual({ version: readA.version + 1 });
    const stale = await b.rpc('config', 'setString', [key, '["b"]'], { base: readB.version }).catch((err) => err);
    expect(stale.code).toBe('staleBase');
    expect(stale.current).toEqual({ value: written, version: accepted.version });
    await expect(c.rpc('config', 'setString', [key, '["c"]'])).rejects.toThrow(/staleBase/);
    const current = await d.rpc('config', 'getString', [key, '[]']);
    expect(current).toEqual({ value: written, version: accepted.version });
    // The value already stored: accepted, and it raises nothing.
    expect(await d.rpc('config', 'setString', [key, current.value], { base: current.version })).toEqual({
        version: current.version
    });
    expect(await d.rpc('config', 'getString', [key, '[]'])).toEqual({ value: written, version: current.version });
    await settle(1_000);
    expect(stream.messages.filter((m) => m.t === 'config' && m.key === key)).toHaveLength(1);
    const stored = queryDatabase(server, `SELECT value FROM configs WHERE key = 'config:${key.toLowerCase()}'`);
    expect(stored).toEqual([{ value: written }]);
});

scenario('S38', 'A client opens the profile of a friend whose bio changed', async () => {
    const { server, fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    const stream = await watcher.sync();
    const client = await world.headless(server);
    await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    // A change is only one against a bio the server already holds.
    seedUserProfile(server, fake, CAROL);
    const before = rowsFor(server, fake, 'feed_bio', CAROL.id);
    fake.updateFriend(CAROL.id, { bio: 'A fixture bio, changed' });

    // Opening the dialog fetches the public profile; a dialog the headless app cannot draw may throw after that.
    await client.callFunction('coordinators.user.showUserDialog', [CAROL.id]).catch(() => {});
    await stream.waitForMessage('row', (m) => JSON.stringify(m.rows).includes('A fixture bio, changed'), 30_000);
    await settle(2_000);
    expect(rowsFor(server, fake, 'feed_bio', CAROL.id)).toBe(before + 1);
});

scenario('S39', 'A client discovers a group change before the server does', async () => {
    const { server, fake } = await world.get();
    const [client, watcher] = await signedInClients(server, 2);
    const stream = await watcher.sync();
    const group = 'grp_00000000-0000-4000-8000-000000000039';
    const groupJson = (name: string) => ({
        id: group,
        name,
        ownerId: '',
        iconUrl: '',
        roles: [],
        memberCount: 2,
        membershipStatus: 'member'
    });
    fake.setRoute(`GET /groups/${group}`, { body: groupJson('Fixture Group') });

    // The server joins the group first, as the current user's presence reports it: a change upstream
    // recognises needs a group the server already counts as the user's, under its old name.
    const ownRoute = fake.route('GET /auth/user');
    const self = currentUserBody(fake.account, fake.friends);
    fake.setRoute('GET /auth/user', { body: { ...self, presence: { ...self.presence, groups: [group] } } });
    try {
        await client.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/auth/user`, method: 'GET' }]);
        await waitFor(
            () => fake.requests.some((r) => r.method === 'GET' && r.path.includes(`/groups/${group}`)),
            30_000
        );
    } finally {
        fake.setRoute('GET /auth/user', ownRoute);
    }
    await settle(2_000);

    const groupChanges = () =>
        countRows(server, `SELECT 1 FROM ${userTable(fake, 'notifications')} WHERE type = 'groupChange'`);
    const before = groupChanges();
    // The group was renamed; a client's fetch of the list is the first to show it.
    const renamed = {
        ...groupJson('Fixture Group Renamed'),
        id: 'gmem_00000000-0000-4000-8000-000000000039',
        groupId: group,
        isRepresenting: false
    };
    fake.setRoute(`GET /users/${fake.account.id}/groups`, { body: [renamed] });

    await client.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/users/${fake.account.id}/groups`, method: 'GET' }]);
    await stream.waitForObserved('groupList', (m) => m.kind === 'groupList');
    await waitFor(() => groupChanges() === before + 1, 30_000);
    await settle(2_000);
    expect(groupChanges()).toBe(before + 1);
    fake.setRoute(`GET /users/${fake.account.id}/groups`, { body: [] });
});

scenario('S40', 'A signed-out client sees the server publish the current user', async () => {
    const { server, fake } = await world.get();
    const [probe] = await signedInClients(server, 1);
    await probe.sync();
    // The signed-in client first: a logout removes the shared last-user setting, so a client started after it
    // would not sign in by itself.
    const signedIn = await world.headless(server);
    await signedIn.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    const signedOut = await world.headless(server);
    // Loaded before the logout: upstream's sign-in, still adding friends, sets "logged in" again after one.
    await signedOut.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    const { value: lastUser } = await probe.rpc('config', 'getString', ['lastUserLoggedIn', '']);
    await signedOut.callAction('auth', 'handleLogoutEvent');
    await signedOut.waitForState('watchState.isLoggedIn', (value) => value === false);
    // Put back for the scenarios after this one, whose clients sign in as the last user.
    await probe.rpc('config', 'setString', ['lastUserLoggedIn', lastUser]);

    const ownName = await signedIn.getState('stores.user.currentUser.displayName');

    // Another client fetches the current user: every other client is sent it as observed.
    const stream = await probe.sync();
    const fetchCurrentUser = () =>
        probe.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/auth/user`, method: 'GET' }]);
    expect((await fetchCurrentUser()).Item1).toBe(200);
    await stream.waitForMessage('observed', (m) => m.kind === 'currentUser');
    await settle(2_000);
    expect(await signedOut.getState('watchState.isLoggedIn')).toBe(false);
    expect(await signedIn.getState('stores.user.currentUser.id')).toBe(fake.account.id);

    // A current user for another id: the signed-in client ignores it.
    const other = { id: 'usr_00000000-0000-4000-9000-000000000040', displayName: 'Someone Else' };
    const ownRoute = fake.route('GET /auth/user');
    fake.setRoute('GET /auth/user', { body: other });
    try {
        expect((await fetchCurrentUser()).Item1).toBe(200);
        await stream.waitForMessage(
            'observed',
            (m) => m.kind === 'currentUser' && JSON.stringify(m).includes(other.id)
        );
    } finally {
        fake.setRoute('GET /auth/user', ownRoute);
    }
    await settle(2_000);
    expect(await signedIn.getState('stores.user.currentUser.id')).toBe(fake.account.id);
    expect(await signedIn.getState('stores.user.currentUser.displayName')).toBe(ownName);
    expect(await signedOut.getState('watchState.isLoggedIn')).toBe(false);
});

scenario('S41', "The server's pipeline drops and reconnects while three friends change state", async () => {
    // A server of its own: on the shared one, a change an earlier scenario left unseen is caught up here too.
    const server = await world.own();
    const { fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    const stream = await syncWhenReady(watcher);
    const clients = [await world.headless(server), await world.headless(server)];
    for (const client of clients) {
        await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    }
    const tables = ['feed_gps', 'feed_online_offline', 'feed_status'];
    const total = () =>
        tables.reduce((sum, table) => sum + countRows(server, `SELECT 1 FROM ${userTable(fake, table)}`), 0);
    const before = total();
    // Three changes from whatever earlier scenarios left: each is a real change.
    const current = (id: string) => fake.friends.find((friend) => friend.id === id);
    const aliceLocation = current(ALICE.id).location === `${WORLD}:411` ? `${WORLD}:412` : `${WORLD}:411`;
    const daveStatus = current(DAVE.id).status === 'join me' ? 'ask me' : 'join me';

    // The pipeline drops; meanwhile three friends change, which the server sees only in its catch-up.
    expect(fake.dropSockets()).toBeGreaterThan(0);
    // A move rather than going offline: upstream holds an offline change for 170 s against
    // flapping, and the server, now the only writer, waits that out before its row.
    fake.updateFriend(ALICE.id, { location: aliceLocation });
    fake.updateFriend(BOB.id, { location: `${WORLD}:410` });
    fake.updateFriend(DAVE.id, { status: daveStatus });

    await stream.waitForObserved('pipeline catch-up', (m) => m.catchUp === true, 60_000);
    await settle(3_000);
    expect(total()).toBe(before + 3);
    for (const client of clients) {
        const alerts = (await client.getRecords()).filter(
            (record) => record.kind === 'noty' && [ALICE, BOB, DAVE].some((f) => record.text?.includes(f.displayName))
        );
        expect(alerts).toEqual([]);
    }
});

// Last: it reads the record of every scenario above, and drives one more round of its own.
scenario('S14', 'Any scripted run', async () => {
    const { server, fake } = await world.get();
    const [click, watcher] = await signedInClients(server, 2);
    await watcher.sync();
    const clients = [await world.headless(server), await world.headless(server)];
    for (const client of clients) {
        await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    }
    await click.rpc('config', 'setString', ['VRCX_autoAcceptInviteRequests', 'All']);
    inviteFrom(fake, DAVE, 'not_00000000-0000-4000-8000-0000000000s14');
    fake.pushFrame(friendLocation(DAVE, `${WORLD}:140`));
    // A scripted click: the one kind of non-GET request a client may cause.
    fake.setRoute('POST /userNotes', { body: { id: 'unt_fixture' } });
    await click.rpc('webapi', 'Execute', [
        { url: `${fake.apiBase}/userNotes`, method: 'POST', body: JSON.stringify({ targetUserId: DAVE.id, note: 'x' }) }
    ]);
    await settle(3_000);

    const records = readCallerRecord(server.logs()).filter((entry) => entry.method !== 'GET');
    const clicks = records.filter((entry) => entry.caller === `client:${click.clientId}`);
    const others = records.filter((entry) => entry.caller !== `client:${click.clientId}`);
    expect(clicks).toHaveLength(1);
    expect(others.length).toBeGreaterThan(0);
    // Every non-GET no click caused is the server's own.
    expect(others.filter((entry) => entry.caller !== 'server')).toEqual([]);
    const nonGets = fake.requests.filter((r) => r.method !== 'GET' && r.method !== 'UPGRADE');
    expect(nonGets).toHaveLength(records.length);
});
