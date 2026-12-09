/**
 * The harness itself: a server started from the template logs in to the fake
 * and opens its pipeline, the scripted client's requests pass the server's
 * origin check, and no request leaves loopback.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    connect,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    waitFor,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from './harness/index.ts';

/** Upstream's VRChat status check, which the fake refuses at every boot. */
const EXPECTED_OFF_LOOPBACK = /^CONNECT status\.vrchat\.com:443$/;

describe('server harness', () => {
    let fake: FakeVRChat;
    let template: Template;
    let server: ServerUnderTest;
    let bootRequests: number;

    beforeAll(async () => {
        fake = await startFakeVRChat();
        template = await prepareTemplateDatabase(fake);
        bootRequests = fake.requests.length;
        server = await startServer({ template });
    });

    afterAll(async () => {
        await server?.stop();
        server?.scratch.remove();
        template?.scratch.remove();
        await fake?.close();
    });

    it('restores the saved session from the fake and opens the pipeline', async () => {
        await fake.waitForSocket(60_000);
        const served = fake.requests.slice(bootRequests).map((r) => `${r.method} ${r.path}`);

        expect(served).toContain('GET /api/1/auth/user');
        expect(served).toContain('GET /api/1/auth');
        expect(served).toContain('UPGRADE /');
        const upgrade = fake.requests.find((r) => r.method === 'UPGRADE');
        expect(upgrade?.query.auth).toBeTruthy();
    });

    it('needs no route the fake lacks, and nothing leaves loopback', () => {
        expect(fake.unhandled.map((r) => `${r.method} ${r.path}`)).toEqual([]);
        expect(fake.offLoopback.filter((entry) => !EXPECTED_OFF_LOOPBACK.test(entry))).toEqual([]);
        for (const request of fake.requests) {
            expect(request.headers.host).toMatch(/^(localhost|127\.0\.0\.1):\d+$/);
        }
    });

    it("relays the fake's pipeline frames to a scripted client, past the origin check", async () => {
        const client = await connect(server);
        expect(await client.rpc('config', 'getString', ['lastUserLoggedIn', ''])).toBe(fake.account.id);
        const stream = await client.stream();

        await waitFor(() => fake.sockets() > 0, 30_000);
        fake.pushFrame({ type: 'friend-delete', content: { userId: 'usr_harness-frame' } });
        const frame = await stream.waitForFrame((f) => f?.type === 'friend-delete', 10_000);
        expect(JSON.parse(frame.content)).toEqual({ userId: 'usr_harness-frame' });

        await client.close();
        expect(server.logs()).not.toMatch(/Cross-origin (request|socket) refused/);
    });
});
