/**
 * The server is killed while a client's request runs, then restarted on the
 * same database, and the client repeats the request with the same id.
 *
 * - A user write the gateway wraps is stored once, whether the kill came before or after it committed: an additive one,
 *   so a second run would show as a second row.
 * - A change sent to VRChat is never sent again: the repeat is told the outcome is unknown.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, expect, test } from 'vitest';

import {
    connect,
    prepareTemplateDatabase,
    restartServer,
    startFakeVRChat,
    startServer,
    waitFor,
    type FakeVRChat,
    type ScriptedClient,
    type ServerUnderTest,
    type Template
} from '../harness/index.ts';
const FRIEND = 'usr_00000000-0000-4000-8000-000000000020';
const entry = (at: string) => ({ created_at: at, type: 'Friend', userId: FRIEND, displayName: 'Player 020' });

let fake: FakeVRChat;
let template: Template;
const started: ServerUnderTest[] = [];

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
});

afterAll(async () => {
    for (const server of started) {
        await server.kill();
    }
    started[0]?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

async function start(previous?: ServerUnderTest): Promise<ServerUnderTest> {
    const server =
        previous === undefined ? await startServer({ template }) : await restartServer(previous, { template });
    started.push(server);
    return server;
}

/** A client once the server has signed in and chosen the account's tables. */
async function signedInClient(server: ServerUnderTest): Promise<ScriptedClient> {
    const client = await connect(server);
    await waitFor(async () => {
        try {
            await client.rpc('db', 'getFriendLogHistoryForUserId', [FRIEND]);
            return true;
        } catch {
            return false;
        }
    }, 120_000);
    return client;
}

/** The friend-log rows for the one friend: the write inserts a row each time it runs. */
async function rows(client: ScriptedClient): Promise<number> {
    return (await client.rpc('db', 'getFriendLogHistoryForUserId', [FRIEND])).length;
}

test('the server is killed during a wrapped write, and the client repeats it', async () => {
    let server = await start();
    let client = await signedInClient(server);
    expect(await rows(client)).toBe(0);

    // Killed as soon as the request is written: before or after it commits.
    const during = randomUUID();
    const first = [[entry('2026-12-10T10:00:00.000Z')]];
    await client.rpcAttempt('db', 'addFriendLogHistoryArray', first, during, { dropReply: true });
    await server.kill();
    server = await start(server);
    client = await signedInClient(server);
    const afterKill = await client.rpcAttempt('db', 'addFriendLogHistoryArray', first, during);
    expect(afterKill).toEqual({ status: 200, body: { ok: true, result: null } });
    expect(await rows(client)).toBe(1);

    // Killed once it has committed and its reply was lost: the repeat is answered from the record.
    const committed = randomUUID();
    const second = [[entry('2026-12-10T10:01:00.000Z')]];
    expect(await client.rpcAttempt('db', 'addFriendLogHistoryArray', second, committed)).toEqual({
        status: 200,
        body: { ok: true, result: null }
    });
    await server.kill();
    server = await start(server);
    client = await signedInClient(server);
    expect(await client.rpcAttempt('db', 'addFriendLogHistoryArray', second, committed)).toEqual({
        status: 200,
        body: { ok: true, result: null }
    });
    expect(await rows(client)).toBe(2);
    await client.close();
});

test('the server is killed during a change sent to VRChat, and the client repeats it', async () => {
    const path = `/users/${fake.account.id}`;
    // VRChat never answers, so the server is killed with the request in flight.
    fake.setRoute(`PUT ${path}`, () => new Promise(() => {}));
    const sentToFake = () => fake.requests.filter((req) => req.method === 'PUT' && req.path === `/api/1${path}`).length;

    let server = await start();
    let client = await signedInClient(server);
    const request = [{ url: `${fake.apiBase}${path}`, method: 'PUT', body: JSON.stringify({ status: 'busy' }) }];
    const id = randomUUID();
    await client.rpcAttempt('webapi', 'Execute', request, id, { dropReply: true });
    await waitFor(() => sentToFake() === 1, 30_000);
    await server.kill();

    server = await start(server);
    client = await signedInClient(server);
    const repeat = await client.rpcAttempt('webapi', 'Execute', request, id);
    expect(repeat?.status).toBe(200);
    expect(repeat?.body).toMatchObject({ ok: false, code: 'unknownOutcome' });
    expect(await client.rpcAttempt('request', 'status', [id, 60_000], randomUUID())).toEqual({
        status: 200,
        body: { ok: true, result: { state: 'interrupted' } }
    });
    expect(sentToFake()).toBe(1);
    await client.close();
});
