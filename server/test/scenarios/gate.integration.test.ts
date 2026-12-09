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
    fakeFriend,
    readCallerRecord,
    waitFor,
    type FakeFriend,
    type FakeVRChat,
    type ScriptedClient,
    type ServerUnderTest
} from '../harness/index.ts';
import { DEFAULT_ACCOUNT } from '../harness/fake-vrchat.ts';
import { NotBuiltYet } from '../harness/scripted-client.ts';
import { scenario } from './scenario.ts';
import { countRows, queryDatabase, scenarioServer, settle, userTable, waitForSignedIn } from './setup.ts';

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

    fake.pushFrame({ type: 'friend-offline', content: { userId: BOB.id, platform: '' } });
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
});

scenario('S3', 'A client calls an event method over RPC', async () => {
    const { server, fake } = await world.get();
    const [client] = await signedInClients(server, 1);
    // Event methods are refused once clients learn of rows over the sync channel instead of writing them.
    await (await client.sync()).close();
    const before = rowsFor(server, fake, 'feed_gps', DAVE.id);
    await expect(
        client.rpc('db', 'addGPSToDatabase', [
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
        ])
    ).rejects.toThrow(/addGPSToDatabase/);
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
    await stream.waitForMessage('observed', (m) => m.kind === 'user' && JSON.stringify(m.items).includes(ALICE.id));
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
    await waitFor(() => sent().length > 0 && hidden().length > 0, 30_000);
    await settle(2_000);
    if (sent().length > 1) {
        throw new NotBuiltYet('clients leaving auto-accept to the server');
    }
    expect(sent()).toHaveLength(1);
    expect(hidden()).toHaveLength(1);
    for (const client of clients) {
        const toasts = (await client.getRecords()).filter((record) => record.text?.includes('Auto invite sent to'));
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
    await app.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    const inTable = async (location: string) =>
        ((await app.getState('stores.feed.feedTableData')) as { location?: string }[]).filter(
            (row) => row.location === location
        ).length;

    // The lookup's reply is computed before the push and reaches the table after it.
    const first = `${WORLD}:400`;
    await app.holdRpc('lookupFeedDatabase');
    const lookup = app.callAction('feed', 'feedTableLookup');
    await waitFor(async () => (await app.heldRpc('lookupFeedDatabase')) === 1, 30_000);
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
    const again = app.callAction('feed', 'feedTableLookup');
    await waitFor(async () => (await app.heldRpc('lookupFeedDatabase')) === 1, 30_000);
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
        const table = (await client.getState('stores.friend.friendLogTable.data')) as { userId: string }[];
        expect(table.filter((row) => row.userId === newFriend.id)).toHaveLength(1);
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
    const before = rowsFor(server, fake, 'feed_bio', CAROL.id);
    fake.updateFriend(CAROL.id, { bio: 'A fixture bio, changed' });

    await client.callAction('user', 'showUserDialog', [CAROL.id]).catch(() => {});
    await stream.waitForMessage('row', (m) => JSON.stringify(m.rows).includes('A fixture bio, changed'), 30_000);
    await settle(2_000);
    expect(rowsFor(server, fake, 'feed_bio', CAROL.id)).toBe(before + 1);
});

scenario('S39', 'A client discovers a group change before the server does', async () => {
    const { server, fake } = await world.get();
    const [client, watcher] = await signedInClients(server, 2);
    const stream = await watcher.sync();
    const group = 'grp_00000000-0000-4000-8000-000000000039';
    const groups = [{ id: group, groupId: group, name: 'Fixture Group', memberCount: 2, isRepresenting: false }];
    fake.setRoute(`GET /users/${fake.account.id}/groups`, { body: groups });
    const groupChanges = () =>
        countRows(server, `SELECT 1 FROM ${userTable(fake, 'notifications')} WHERE type = 'groupChange'`);
    const before = groupChanges();

    await client.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/users/${fake.account.id}/groups`, method: 'GET' }]);
    await stream.waitForMessage('observed', (m) => m.kind === 'groupList');
    await waitFor(() => groupChanges() === before + 1, 30_000);
    await settle(2_000);
    expect(groupChanges()).toBe(before + 1);
});

scenario('S40', 'A signed-out client sees the server publish the current user', async () => {
    const { server, fake } = await world.get();
    const [probe] = await signedInClients(server, 1);
    await probe.sync();
    const signedOut = await world.headless(server);
    await signedOut.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    await signedOut.callAction('auth', 'handleLogoutEvent');
    await signedOut.waitForState('watchState.isLoggedIn', (value) => value === false);
    const signedIn = await world.headless(server);
    await signedIn.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);

    const ownName = await signedIn.getState('stores.user.currentUser.displayName');

    // The server's poll of the current user.
    const stream = await probe.sync();
    fake.pushFrame({ type: 'user-update', content: { userId: fake.account.id, user: { id: fake.account.id } } });
    await stream.waitForMessage('observed', (m) => m.kind === 'currentUser');
    await settle(2_000);
    expect(await signedOut.getState('watchState.isLoggedIn')).toBe(false);
    expect(await signedIn.getState('stores.user.currentUser.id')).toBe(fake.account.id);

    // A current user for another id: the signed-in client ignores it.
    const other = { id: 'usr_00000000-0000-4000-9000-000000000040', displayName: 'Someone Else' };
    fake.pushFrame({ type: 'user-update', content: { userId: other.id, user: other } });
    await stream.waitForMessage('observed', (m) => m.kind === 'currentUser' && JSON.stringify(m).includes(other.id));
    await settle(2_000);
    expect(await signedIn.getState('stores.user.currentUser.id')).toBe(fake.account.id);
    expect(await signedIn.getState('stores.user.currentUser.displayName')).toBe(ownName);
    expect(await signedOut.getState('watchState.isLoggedIn')).toBe(false);
    // The server's own current user is put back for the scenarios after this one.
    fake.pushFrame({ type: 'user-update', content: { userId: fake.account.id, user: { id: fake.account.id } } });
    await settle(2_000);
});

scenario('S41', "The server's pipeline drops and reconnects while three friends change state", async () => {
    const { server, fake } = await world.get();
    const [watcher] = await signedInClients(server, 1);
    const stream = await watcher.sync();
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
    expect(current(ALICE.id).location).not.toBe('offline');
    const daveStatus = current(DAVE.id).status === 'join me' ? 'ask me' : 'join me';

    // The pipeline drops; meanwhile three friends change, which the server sees only in its catch-up.
    expect(fake.dropSockets()).toBeGreaterThan(0);
    fake.updateFriend(ALICE.id, { state: 'offline', location: 'offline' });
    fake.updateFriend(BOB.id, { location: `${WORLD}:410` });
    fake.updateFriend(DAVE.id, { status: daveStatus });

    await stream.waitForMessage('observed', (m) => m.catchUp === true, 60_000);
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
    if (others.some((entry) => entry.caller !== 'server')) {
        throw new NotBuiltYet('clients leaving the pipeline’s side effects to the server');
    }
    const nonGets = fake.requests.filter((r) => r.method !== 'GET' && r.method !== 'UPGRADE');
    expect(nonGets).toHaveLength(records.length);
});
