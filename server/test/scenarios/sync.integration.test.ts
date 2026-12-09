/**
 * The sync channel against the real `serve`:
 *
 * - S11: a client that stops reading is closed as a slow consumer (4001) rather than held in the server's memory, and the
 *   server keeps serving.
 * - A resume whose gap is larger than the replay limit is answered with `resumed: false`, not a partial replay (the
 *   server's half of S35; the client's, one resync and no reconnect loop, needs the client on the link).
 */
import { afterAll, beforeAll, expect, test } from 'vitest';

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

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
    server = await startServer({ template });
    await fake.waitForSocket(60_000);
});

afterAll(async () => {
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
    for (let i = 0; i < 80; i++) {
        fake.pushFrame(paddingFrame(64 * 1024));
    }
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
