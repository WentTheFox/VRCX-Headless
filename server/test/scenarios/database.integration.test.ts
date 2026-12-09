/**
 * S13: 2,000 statements issued in one turn must not hold the server's event
 * loop. The burst runs inside the server, through `window.SQLite` as an
 * upstream loop of un-awaited writes does (the launcher's test-only
 * preload, `LOOP_MONITOR`), and the longest block is read from that
 * preload's event-loop monitor.
 *
 * Until the large-database generator exists it runs against the template
 * database. The limit is ten times the 50 ms slice: wide enough for a slow
 * runner, narrow enough to catch the stall the time-slicer prevents (the
 * same burst run unsliced holds the loop for seconds).
 */
import { afterAll, beforeAll, expect } from 'vitest';

import {
    LOOP_MONITOR,
    longestLoopBlock,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    waitFor,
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
    // Let boot's own work settle, so the windows below hold only the burst.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const before = server.logs().length;

    server.child.stdin.write(`burst ${STATEMENTS}\n`);
    await waitFor(() => server.logs().slice(before).includes('loop-monitor burst-'), 120_000);
    expect(server.logs().slice(before)).toContain(`loop-monitor burst-done statements=${STATEMENTS}`);

    // Two monitor windows after the burst, so its last one is reported.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const longest = longestLoopBlock(server.logs().slice(before));
    console.log(`S13 longest event-loop block: ${longest} ms`);
    expect(longest).not.toBeNull();
    expect(longest).toBeLessThan(LIMIT_MS);
});
