/**
 * S13: 2,000 statements issued in one turn must not hold the server's event
 * loop. The burst runs inside the server, through `window.SQLite` as an
 * upstream loop of un-awaited writes does (the launcher's test-only
 * preload, `LOOP_MONITOR`), and the longest block is read from that
 * preload's event-loop monitor.
 *
 * It runs on a copy of the large database (`VRCX_LARGE_DATABASE`, the
 * workflow's cached file, or one generated first), and checks the server
 * really has that file open. The limit is ten times the 50 ms slice: wide enough for a slow
 * runner, narrow enough to catch the stall the time-slicer prevents (the
 * same burst run unsliced holds the loop for seconds).
 */
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, expect } from 'vitest';

import {
    connect,
    largeDatabase,
    LOOP_MONITOR,
    longestLoopBlock,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    userPrefixOf,
    waitFor,
    waitForQuietLoop,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from '../harness/index.ts';
import { scenario } from './scenario.ts';

const STATEMENTS = 2_000;
const LIMIT_MS = 500;

let large: { path: string; remove: () => void };
let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;

beforeAll(async () => {
    large = await largeDatabase();
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake, { database: large.path });
    server = await startServer({ template, preloads: [LOOP_MONITOR] });
});

afterAll(async () => {
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
    large?.remove();
});

/** The friend feed's row count in the large database file itself. */
function feedRowsInFile(file: string, userId: string): number {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${userPrefixOf(userId)}_feed_gps`).get() as { n: number };
        return row.n;
    } finally {
        db.close();
    }
}

scenario('S13', '2,000 statements are issued in one turn', async () => {
    // The server has the large file open, not an empty one.
    const expected = feedRowsInFile(large.path, fake.account.id);
    expect(expected).toBeGreaterThan(100_000);
    const client = await connect(server);
    let served: number | undefined;
    await waitFor(async () => {
        try {
            served = await client.rpc('db', 'getGpsTableSize');
            return true;
        } catch {
            // Until the server has logged in, the account's tables are not chosen yet.
            return false;
        }
    }, 120_000);
    await client.close();
    expect(served).toBe(expected);

    // Let boot's own work settle, so the windows below hold only the burst: on the large database the server
    // reconciles the stored friend list with the fake's.
    await waitForQuietLoop(server);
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
