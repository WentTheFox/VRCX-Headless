/**
 * The headless client boots: the web and the desktop variants each load the
 * client's store graph with their alias set (a missing module or export
 * fails the load), log in through the server, and open the client stream.
 * The server checks the origin of cookie requests, so the web variant's RPC
 * and stream upgrade only succeed if its wrappers send what a browser sends.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startHeadlessClient, type HeadlessClient } from './harness/headless-client/index.ts';
import {
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from './harness/index.ts';

describe('headless client boot', () => {
    let fake: FakeVRChat;
    let template: Template;
    let server: ServerUnderTest;
    const clients: HeadlessClient[] = [];

    beforeAll(async () => {
        fake = await startFakeVRChat();
        template = await prepareTemplateDatabase(fake);
        server = await startServer({ template });
    });

    afterAll(async () => {
        await Promise.all(clients.map((client) => client.stop()));
        await server?.stop();
        server?.scratch.remove();
        template?.scratch.remove();
        await fake?.close();
    });

    for (const kind of ['web', 'desktop'] as const) {
        it(`the ${kind} client loads, logs in through the server and opens the stream`, async () => {
            const client = await startHeadlessClient(server, { kind });
            clients.push(client);

            await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
            expect(await client.getState('stores.user.currentUser.id')).toBe(fake.account.id);
            await client.waitForState('wsState.connected', (value) => value === true, 60_000);

            const records = await client.getRecords();
            expect(Array.isArray(records)).toBe(true);
            expect(records.some((r) => r.kind === 'noty' && r.text.includes(fake.account.displayName))).toBe(true);
            expect(client.logs()).not.toMatch(/ERR_MODULE_NOT_FOUND|does not provide an export named/);
        });
    }

    it('refuses none of their requests on origin', () => {
        expect(server.logs()).not.toMatch(/Cross-origin (request|socket) refused/);
    });
});
