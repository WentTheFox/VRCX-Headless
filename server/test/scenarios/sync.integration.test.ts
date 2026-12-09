/**
 * The sync channel against the real `serve`:
 *
 * - S11: a client that stops reading is closed as a slow consumer (4001) rather than held in the server's memory, and the
 *   server keeps serving.
 * - S35: a resume whose gap is larger than the replay limit is answered with `resumed: false`, not a partial replay, and
 *   the web client on the link catches up once and stays connected, with no reconnect loop.
 */
import { afterAll, beforeAll, expect, test } from 'vitest';

import { startHeadlessClient, type HeadlessClient } from '../harness/headless-client/index.ts';
import {
    connect,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    waitFor,
    type FakeVRChat,
    type ScriptedClient,
    type ServerUnderTest,
    type SyncConnection,
    type Template
} from '../harness/index.ts';
import { scenario } from './scenario.ts';

let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;
let webClient: HeadlessClient | null = null;

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
    server = await startServer({ template });
    await fake.waitForSocket(60_000);
});

afterAll(async () => {
    await webClient?.stop();
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

/** Connects once the server's account is ready; until then the upgrade is refused with 503. */
async function syncWhenReady(client: ScriptedClient, options = {}): Promise<SyncConnection> {
    let sync: SyncConnection | null = null;
    await waitFor(async () => {
        try {
            sync = await client.connectSync(options);
            return true;
        } catch (err) {
            if (/refused: 503/.test(String(err))) {
                return false;
            }
            throw err;
        }
    }, 120_000);
    return sync;
}

/** What `/api/health` reports now. */
async function health(client: ScriptedClient): Promise<any> {
    const reply = await client.request('GET', '/api/health');
    expect(reply.status).toBe(200);
    return JSON.parse(reply.body).result;
}

let padding = 0;
/** A pipeline frame of an unknown type, about `bytes` long, each one different. */
function paddingFrame(bytes: number): string {
    padding += 1;
    return JSON.stringify({ type: 'harness-padding', content: '{}', n: padding, pad: 'x'.repeat(bytes) });
}

scenario('S11', 'a client that stops reading is closed, not buffered for ever', async () => {
    const client = await connect(server);
    const sync = await syncWhenReady(client);
    await sync.waitForFrame((frame) => frame.t === 'hello');
    expect((await health(client)).sync.clients.map((listed) => listed.clientId)).toContain(client.clientId);
    sync.stopReading();

    const before = server.logs().length;
    // Far more than the 8 MiB limit plus what the operating system buffers on loopback.
    for (let i = 0; i < 1600 && !server.logs().slice(before).includes('reading too slowly'); i++) {
        fake.pushFrame(paddingFrame(64 * 1024));
        if (i % 50 === 49) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    }
    await waitFor(() => server.logs().slice(before).includes('reading too slowly'), 30_000);
    sync.resumeReading();
    expect((await sync.closed).code).toBe(4001);

    // Still serving, and a fresh connection is accepted.
    expect(await client.rpc('config', 'getString', ['lastUserLoggedIn', ''])).toBe(fake.account.id);
    const again = await syncWhenReady(client);
    expect((await again.waitForFrame((frame) => frame.t === 'hello')).resumed).toBe(false);
    await client.close();
});

test('a resume over the replay limit is refused whole, not replayed in part', async () => {
    const client = await connect(server);
    const sync = await syncWhenReady(client);
    const hello = await sync.waitForFrame((frame) => frame.t === 'hello');
    await sync.close();

    // More than the 4 MiB a resume may replay, but within what the buffer keeps.
    const watcher = await connect(server);
    const watching = await syncWhenReady(watcher);
    await watching.waitForFrame((frame) => frame.t === 'hello');
    let last = '';
    for (let i = 0; i < 80; i++) {
        last = paddingFrame(64 * 1024);
        fake.pushFrame(last);
    }
    // Every frame is on the server before the resume, or it could fit in the limit.
    await watching.waitForFrame((frame) => frame.t === 'vrc' && frame.raw === last);
    await watcher.close();
    const refusedBefore = (await health(client)).sync.resumesRefusedForSize;
    const resumed = await syncWhenReady(client, { epoch: hello.epoch, after: hello.seq });
    const next = await resumed.waitForFrame((frame) => frame.t === 'hello');
    expect(next.resumed).toBe(false);
    expect(next.seq).toBeGreaterThan(hello.seq);
    // Nothing replayed: the next message, if any, is live.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(resumed.frames.filter((frame) => frame.t === 'vrc' && frame.seq <= next.seq)).toEqual([]);
    const after = await health(client);
    expect(after.sync.resumesRefusedForSize).toBe(refusedBefore + 1);
    // The fake VRChat's frames reached the server's pipeline.
    expect(after.vrchat).toMatchObject({ signedIn: true, lastPipelineFrameAgeMs: expect.any(Number) });
    await client.close();
});

scenario('S35', 'a client resuming over the replay limit catches up once, with no reconnect loop', async () => {
    webClient = await startHeadlessClient(server, { kind: 'web' });
    await webClient.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    await webClient.waitForState('sync.hellos', (value) => value >= 1, 60_000);
    await webClient.waitForState('wsState.connected', (value) => value === true, 60_000);

    // Drop the connection and keep it down while more than a resume may replay is published.
    const watcher = await connect(server);
    const watching = await syncWhenReady(watcher);
    await watching.waitForFrame((frame) => frame.t === 'hello');
    await webClient.syncControl('block');
    await webClient.syncControl('drop');
    let last = '';
    for (let i = 0; i < 80; i++) {
        last = paddingFrame(64 * 1024);
        fake.pushFrame(last);
    }
    // Every frame is on the server before the client may come back.
    await watching.waitForFrame((frame) => frame.t === 'vrc' && frame.raw === last);
    await watcher.close();
    await waitFor(async () => (await webClient.getState('sync.link.state')) === 'reconnecting', 10_000);
    await webClient.syncControl('unblock');

    await webClient.waitForState('sync.hellos', (value) => value === 2, 30_000);
    await webClient.waitForState('sync.link.state', (value) => value === 'connected', 10_000);
    expect(await webClient.getState('sync.refusedResumes')).toBe(1);
    await webClient.waitForState('sync.catchUps', (value) => value === 1, 10_000);
    // No loop: still the one connection a while later, and the pipeline shows connected.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await webClient.getState('sync.hellos')).toBe(2);
    expect(await webClient.getState('sync.catchUps')).toBe(1);
    expect(await webClient.getState('wsState.connected')).toBe(true);
    expect(webClient.logs()).not.toMatch(/Catch-up after a sync gap failed|out of sequence/);
});
