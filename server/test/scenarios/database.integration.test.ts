/**
 * S13: a burst of 2,000 statements must not hold the server's event loop.
 *
 * Until the large-database generator exists this runs against the template
 * database, with the burst sent as 2,000 concurrent RPC writes and reads, and
 * reads the longest block from the server's own event-loop monitor. The
 * limit is ten times the 50 ms slice: wide enough for a slow runner, narrow
 * enough to catch the multi-second stall the time-slicer prevents.
 */
import { afterAll, beforeAll, expect } from 'vitest';

import {
    connect,
    LOOP_MONITOR,
    longestLoopBlock,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from '../harness/index.ts';
import { scenario } from './scenario.ts';

const STATEMENTS = 2_000;
const LIMIT_MS = 500;

let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
    server = await startServer({ template, preloads: [LOOP_MONITOR] });
});

afterAll(async () => {
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

scenario('S13', '2,000 statements are issued in one turn', async () => {
    const client = await connect(server);
    // Let boot's own work settle, so the window below holds only the burst.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const before = server.logs().length;

    const calls = Array.from({ length: STATEMENTS }, (_, i) =>
        i % 2 === 0
            ? client.rpc('config', 'setString', [`harness_burst_${i}`, String(i)])
            : client.rpc('config', 'getString', [`harness_burst_${i - 1}`, ''])
    );
    await Promise.all(calls);
    expect(await client.rpc('config', 'getString', [`harness_burst_${STATEMENTS - 2}`, ''])).toBe(
        String(STATEMENTS - 2)
    );

    // Two monitor windows after the burst, so its last one is reported.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const longest = longestLoopBlock(server.logs().slice(before));
    console.log(`S13 longest event-loop block: ${longest} ms`);
    expect(longest).not.toBeNull();
    expect(longest).toBeLessThan(LIMIT_MS);
});
