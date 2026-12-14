/**
 * The resumable sync channel and the reliable RPC: a slow client is cut off
 * rather than buffered without end (S11), clients resume or resync across a
 * restart (S12, S29), a write whose reply is lost is answered from the
 * server's record (S19, S20), a request to VRChat cut by a crash is reported
 * as unknown (S21), the app's link settles a write it could not confirm (S22), and
 * a resume too large to replay is refused whole, and the app's link catches up
 * once without a reconnect loop (S35).
 *
 * S12, S20, S21 and S29 kill their own server.
 */
import { randomUUID } from 'node:crypto';
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from 'vitest';

import { DEFAULT_ACCOUNT, fakeFriend, waitFor, type ScriptedClient, type ServerUnderTest } from '../harness/index.ts';
import { scenario } from './scenario.ts';
import { countRows, scenarioServer, settle, syncWhenReady, userTable, waitForSignedIn } from './setup.ts';

const FRIEND = fakeFriend(1);

const world = scenarioServer({ fake: { friends: [FRIEND] } });

/**
 * User writes that append a row each time they run, named by `note` so a duplicate shows: the friend-log array
 * writer, and the single-row writer, which runs beneath the server's near-duplicate filter and is recorded in two
 * steps rather than in its own transaction.
 */
const USER_WRITES = ['addFriendLogHistoryArray', 'addFriendLogHistory'] as const;

function userWrite(note: string, method: (typeof USER_WRITES)[number]) {
    const row = { created_at: new Date().toJSON(), type: 'FriendRequest', userId: FRIEND.id, displayName: note };
    return ['db', method, method === 'addFriendLogHistoryArray' ? [[row]] : [row]] as const;
}

function writtenRows(server: ServerUnderTest, note: string): number {
    return countRows(
        server,
        `SELECT 1 FROM ${userTable({ account: DEFAULT_ACCOUNT }, 'friend_log_history')} WHERE display_name = '${note}'`
    );
}

/** A large frame, to fill a client's send buffer quickly. */
const BULK = 'x'.repeat(256 * 1024);

/**
 * Publishes more than the 4 MiB a resume may replay, and resolves once the
 * server has sent the last of it, so a resume cannot be answered before it.
 */
async function publishPastReplayLimit(client: ScriptedClient, fake: { pushFrame: (frame: string) => number }) {
    const watching = await syncWhenReady(client);
    let last = '';
    for (let i = 0; i < 24; i++) {
        last = JSON.stringify({ type: 'see-notification', content: JSON.stringify(`${BULK}${i}`) });
        fake.pushFrame(last);
    }
    await watching.waitForMessage('vrc', (message) => message.raw === last, 30_000);
    await watching.close();
}

scenario('S11', 'A client stops reading', async () => {
    const { server, fake } = await world.get();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const before = await client.health();
    const stream = await client.sync();
    const listed = async () => JSON.stringify(await client.health()).includes(client.clientId);
    await waitFor(listed, 10_000);
    stream.socket.pause();

    // Past the 8 MiB send limit: the server closes the connection instead of buffering on. The client reads
    // nothing until the server has dropped it from its sync clients.
    for (let i = 0; i < 64; i++) {
        fake.pushFrame({ type: 'see-notification', content: JSON.stringify(`${BULK}${i}`) });
    }
    await waitFor(async () => !(await listed()), 60_000);
    stream.socket.resume();
    expect(await stream.closed).toBe(4001);
    // Bounded, not exact: the replay buffer keeps up to 16 MiB of these frames, and the relay holds a few copies
    // of each while it sends them (a run measured 70 MiB). What must not happen is growth with every frame.
    const after = await client.health();
    expect(after.memory.rss - before.memory.rss).toBeLessThan(128 * 1024 * 1024);
});

scenario('S12', 'The server is stopped and started', async () => {
    const server = await world.own();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const stream = await client.sync();
    const app = await world.headless(server);
    // Signed in and loaded: a sign-in whose friends list fails to load signs out again, as upstream's does.
    await app.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);

    const restarted = await world.restart(server);
    // A new epoch: the scripted client is told to resync, and the app's link resyncs on its own.
    const again = await client.sync({ epoch: stream.hello.epoch, after: stream.hello.seq });
    expect(again.hello.resumed).toBe(false);
    expect(again.hello.epoch).not.toBe(stream.hello.epoch);
    await app.waitForState('wsState.connected', (value) => value === true, 60_000);
    await settle(6_000);
    // Upstream's close handler never ran: no reconnect after an unexpected closure, no catch-up refresh.
    expect(app.logs()).not.toMatch(/WebSocket closed|WebSocket reconnected after unexpected closure/);
    expect(await app.getState('watchState.isLoggedIn')).toBe(true);
    await world.client(restarted);
});

scenario('S19', "A client's write is stored and its reply is dropped", async () => {
    const { server } = await world.get();
    const client = await world.client(server);
    await waitForSignedIn(client);
    for (const write of USER_WRITES) {
        const note = `fixture S19 ${write}`;
        const requestId = randomUUID();
        const [target, method, args] = userWrite(note, write);

        await client.rpc(target, method, [...args], { requestId, dropReply: true });
        await waitFor(() => writtenRows(server, note) === 1, 30_000);
        // The retry gets the stored reply; the write is not run again. The row can commit a moment before the
        // request is recorded done, and until then it is still running.
        let status = await client.requestStatus(requestId);
        await waitFor(async () => (status = await client.requestStatus(requestId)).state !== 'running', 10_000);
        expect(status).toMatchObject({ state: 'done' });
        await client.rpc(target, method, [...args], { requestId });
        expect(writtenRows(server, note), write).toBe(1);
    }

    // The app's link retries a write whose reply it lost with the same id, and is answered from the record.
    const app = await world.headless(server);
    await app.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    const [, appMethod, appArgs] = userWrite('fixture S19 app', 'addFriendLogHistoryArray');
    await app.dropRpcReply(appMethod);
    await app.callFunction(`database.${appMethod}`, [...appArgs]);
    const attempts = (await app.rpcCalls()).filter((c) => c.method === appMethod);
    expect(attempts.length).toBeGreaterThan(1);
    expect(new Set(attempts.map((c) => c.requestId)).size).toBe(1);
    expect(writtenRows(server, 'fixture S19 app')).toBe(1);
});

scenario('S20', "The server is killed during a client's write", async () => {
    const server = await world.own();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const writes = USER_WRITES.map((write) => {
        const note = `fixture S20 ${write}`;
        return { write, note, requestId: randomUUID(), call: userWrite(note, write) };
    });

    for (const { requestId, call } of writes) {
        const [target, method, args] = call;
        await client.rpc(target, method, [...args], { requestId, dropReply: true });
    }
    const restarted = await world.restart(server);
    const again = await world.client(restarted);
    await waitForSignedIn(again);
    for (const { write, note, requestId, call } of writes) {
        const [target, method, args] = call;
        // Killed before or after the write committed. Done: the repeat gets the stored reply. Not saved: the id is
        // refused from now on, and the client writes again under a new one.
        const status = await again.requestStatus(requestId, 1_000);
        if (status.state === 'done') {
            await again.rpc(target, method, [...args], { requestId });
        } else {
            expect(status).toMatchObject({ state: 'none' });
            await expect(again.rpc(target, method, [...args], { requestId })).rejects.toThrow(/declared not saved/);
            await again.rpc(target, method, [...args], { requestId: randomUUID() });
        }
        expect(writtenRows(restarted, note), write).toBe(1);
    }
});

scenario('S21', 'The server is killed during a proxied request to VRChat that is not a GET', async () => {
    const server = await world.own();
    const { fake } = await world.get();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const requestId = randomUUID();
    // VRChat holds the request until the server is gone.
    let arrived = 0;
    fake.setRoute('POST /invite/' + FRIEND.id, async () => {
        arrived++;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return { body: {} };
    });

    const call = client
        .rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/invite/${FRIEND.id}`, method: 'POST', body: '{}' }], {
            requestId
        })
        .then(
            () => 'answered',
            () => 'failed'
        );
    await waitFor(() => arrived === 1, 30_000);
    const restarted = await world.restart(server);
    expect(await call).toBe('failed');
    const again = await world.client(restarted);
    // Recorded as started and never finished: the outcome cannot be known, and the request is not sent again.
    expect(await again.requestStatus(requestId, 1_000)).toMatchObject({ state: 'interrupted' });
    await settle(2_000);
    expect(arrived).toBeLessThanOrEqual(1);
});

scenario(
    'S22',
    'The server stays unreachable past the retry window',
    async () => {
        const server = await world.own();
        const client = await world.client(server);
        await waitForSignedIn(client);
        expect(await client.requestStatus(randomUUID(), 1_000)).toMatchObject({ state: 'none' });
        const app = await world.headless(server);
        await app.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
        let current = server;
        const toasts = async (pattern: RegExp) =>
            (await app.getRecords()).filter(
                (r) => r.kind === 'toast' && pattern.test(`${r.title ?? ''} ${r.text ?? ''}`)
            );
        /** The request id of the app's last config write. */
        const lastWriteId = async () => (await app.rpcCalls()).findLast((c) => c.method === 'setString')?.requestId;
        const statusAsked = async (requestId: string) =>
            (await app.rpcCalls()).some(
                (c) => c.target === 'request' && c.method === 'status' && c.args[0] === requestId
            );
        // Through the settings repository the stores call, whose promise the link settles.
        const write = (value: string) =>
            app.callFunction('configRepository.setString', ['VRCX_autoAcceptInviteRequests', value]);
        /** Starts a write whose reply is lost once the server has been killed, so no retry can reach it. */
        const writeLosingReply = async (value: string) => {
            await app.holdRpc('setString');
            await app.dropRpcReply('setString');
            const call = write(value).then(
                () => 'resolved',
                (err: Error) => err.message
            );
            await waitFor(async () => (await app.heldRpc('setString')) > 0, 10_000);
            const requestId = await lastWriteId();
            await current.kill();
            await app.releaseRpc('setString');
            return { requestId, call };
        };

        // Signed in and loaded, so the outage below cuts no sign-in short (that would log the app out).
        await app.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
        await settle(3_000);

        // (a) No attempt reached the server: the call rejects and "not saved" is raised once.
        await current.kill();
        await expect(write('All')).rejects.toBeInstanceOf(Error);
        await waitFor(async () => (await toasts(/not saved/i)).length > 0, 90_000);
        expect(await toasts(/not saved/i)).toHaveLength(1);
        current = await world.restart(current);
        await app.waitForState('wsState.connected', (value) => value === true, 60_000);

        // (b) The write reached the server and its reply was lost, then the server went away past the retry window:
        // the outcome is unknown until reconnect, when `request.status` settles it as saved.
        const { requestId: lostReply, call: pending } = await writeLosingReply('Friends');
        expect(lostReply).toEqual(expect.any(String));
        expect(await pending).toMatch(/may not be saved/);
        current = await world.restart(current);
        await waitFor(() => statusAsked(lostReply), 90_000);
        await waitFor(async () => (await toasts(/change was saved/i)).length > 0, 30_000);
        expect(
            (await (await world.client(current)).rpc('config', 'getString', ['VRCX_autoAcceptInviteRequests', '']))
                .value
        ).toBe('Friends');
        expect(await toasts(/not saved/i)).toHaveLength(1);

        // (c) As (b), but the server comes back only after its record of the write has been pruned: the link's clock
        // has moved on 25 hours, `request.status` answers expired, and the link asks the user to check, never "not saved".
        await current.stop();
        const saved = path.join(current.scratch.dir, 'before-c');
        cpSync(current.scratch.dataDir, saved, { recursive: true });
        current = await world.restart(current);
        await app.waitForState('wsState.connected', (value) => value === true, 60_000);
        const { requestId: pruned, call: lostAgain } = await writeLosingReply('Off');
        expect(pruned).not.toBe(lostReply);
        expect(await lostAgain).toMatch(/may not be saved/);
        // The record is gone, as pruning leaves it.
        rmSync(current.scratch.dataDir, { recursive: true, force: true });
        cpSync(saved, current.scratch.dataDir, { recursive: true });
        await app.advanceClock(25 * 60 * 60 * 1000);
        current = await world.restart(current);
        await waitFor(() => statusAsked(pruned), 90_000);
        await waitFor(async () => (await toasts(/check whether/i)).length > 0, 30_000);
        expect(await toasts(/not saved/i)).toHaveLength(1);
    },
    900_000
);

scenario('S29', "The server restarts while a desktop's game is running, and a request in flight is lost", async () => {
    const server = await world.own();
    const client = await world.client(server);
    await waitForSignedIn(client);
    await client.sync();
    const desktop = await world.headless(server, 'desktop');
    await desktop.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    // A game session with players, as the desktop's LogWatcher hands it to the stores.
    await desktop.setState('stores.game.isGameRunning', true);
    const location = 'wrld_00000000-0000-4000-8000-0000000000d1:29001~region(eu)';
    const at = (offset: number) => new Date(Date.now() - 60_000 + offset).toJSON();
    await desktop.callFunction('coordinators.gameLog.addGameLogEntry', [
        { dt: at(0), type: 'location', location, worldName: 'Fixture World' },
        location
    ]);
    for (const [n, name] of ['Player 001', 'Player 002'].entries()) {
        const userId = `usr_00000000-0000-4000-c000-00000000000${n + 1}`;
        await desktop.callFunction('coordinators.gameLog.addGameLogEntry', [
            { dt: at(1_000 + n), type: 'player-joined', displayName: name, userId },
            location
        ]);
        await desktop.callFunction('coordinators.gameLog.addGameLogEntry', [
            { dt: at(2_000 + n), type: 'avatar-change', displayName: name, userId, avatarName: `Avatar ${n + 1}` },
            location
        ]);
    }
    const read = async () => ({
        players: await desktop.getState('stores.location.lastLocation.playerList'),
        photonLobby: await desktop.getState('stores.photon.photonLobby'),
        // Each player's avatar lives in these two maps: upstream leaves a player's `lastAvatar` empty.
        lastAvatars: await desktop.getState('stores.gameLog.state.lastLocationAvatarList'),
        photonLobbyAvatars: await desktop.getState('stores.photon.photonLobbyAvatars')
    });
    const before = await read();
    expect([...before.players.values()].map((player: any) => player.displayName)).toEqual(['Player 001', 'Player 002']);
    expect([...before.lastAvatars.values()]).toEqual(['Avatar 1', 'Avatar 2']);

    // A request in flight when the server goes: its reply is lost.
    const lost = desktop.callAction('user', 'getCurrentUser').catch(() => {});
    await world.restart(server);
    await lost;
    await desktop.waitForState('wsState.connected', (value) => value === true, 60_000);
    await settle(6_000);
    expect(await read()).toEqual(before);
    expect(await desktop.getState('watchState.isLoggedIn')).toBe(true);
});

scenario('S35', 'A client resumes after a gap whose replay exceeds half the send limit', async () => {
    const { server, fake } = await world.get();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const stream = await syncWhenReady(client);
    const { epoch } = stream.hello;
    const after = stream.messages.at(-1)?.seq ?? stream.hello.seq;
    await stream.close();

    const refusedBefore = (await client.health()).sync.resumesRefusedForSize;
    await publishPastReplayLimit(await world.client(server), fake);
    const again = await syncWhenReady(client, { epoch, after });
    expect(again.hello.resumed).toBe(false);
    expect(again.hello.seq).toBeGreaterThan(after);
    // Refused whole: nothing at or before the hello is replayed, and the refusal is counted.
    await settle(200);
    expect(again.messages.filter((message) => message.t === 'vrc' && message.seq <= again.hello.seq)).toEqual([]);
    const health = await client.health();
    expect(health.sync.resumesRefusedForSize).toBe(refusedBefore + 1);
    expect(health.vrchat).toMatchObject({ signedIn: true, lastPipelineFrameAgeMs: expect.any(Number) });
    // One resync, no loop: the connection stays open.
    await settle(3_000);
    expect(again.socket.readyState).toBe(again.socket.OPEN);
});

test("the app's link resuming over the replay limit resyncs once, with no reconnect loop", async () => {
    const { server, fake } = await world.get();
    const app = await world.headless(server);
    await app.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    await app.waitForState('sync.hellos', (value) => value >= 1, 60_000);
    await app.waitForState('wsState.connected', (value) => value === true, 60_000);
    // A first connection made after sign-in resyncs too; count from here.
    await settle(1_000);
    const resyncs = await app.getState('sync.resyncs');

    // Drop the connection and keep it down while more than a resume may replay is published.
    await app.syncControl('block');
    await app.syncControl('drop');
    await publishPastReplayLimit(await world.client(server), fake);
    await waitFor(async () => (await app.getState('sync.link.state')) === 'reconnecting', 10_000);
    await app.syncControl('unblock');

    await app.waitForState('sync.hellos', (value) => value === 2, 30_000);
    await app.waitForState('sync.link.state', (value) => value === 'connected', 10_000);
    expect(await app.getState('sync.refusedResumes')).toBe(1);
    await app.waitForState('sync.resyncs', (value) => value === resyncs + 1, 30_000);
    // No loop: still the one connection a while later, and the pipeline shows connected.
    await settle(3_000);
    expect(await app.getState('sync.hellos')).toBe(2);
    expect(await app.getState('sync.resyncs')).toBe(resyncs + 1);
    expect(await app.getState('wsState.connected')).toBe(true);
    expect(app.logs()).not.toMatch(/resync failed|out of sequence/);
});
