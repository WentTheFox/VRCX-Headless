/**
 * The database path must not hold the server's event loop: S13, 2,000
 * statements issued in one turn, and S27, one statement that takes 2 s while
 * pipeline frames and client reads arrive.
 *
 * S13: 2,000 statements issued in one turn must not hold the server's event
 * loop. The burst runs inside the server, through `window.SQLite` as an
 * upstream loop of un-awaited writes does (the launcher's test-only
 * preload, `LOOP_MONITOR`), and the longest block is read from that
 * preload's event-loop monitor.
 *
 * It runs on a copy of the large database (`VRCX_LARGE_DATABASE`, the
 * workflow's cached file, or one generated first), and checks the server
 * really has that file open. The limit is 500 ms: wide enough for a slow
 * runner, narrow enough to catch statements running on the main thread again
 * (the same burst run there holds the loop for seconds).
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
import { calibrateLongStatement } from '../harness/long-statement.ts';
import { scenario } from './scenario.ts';
import { syncWhenReady } from './setup.ts';

const STATEMENTS = 2_000;
const LIMIT_MS = 500;
/** How long S27's statement runs, and the latest a frame may reach a client while it does. */
const STATEMENT_MS = 2_000;
const FRAME_LIMIT_MS = 1_000;
const FRAME_INTERVAL_MS = 50;
const READ_INTERVAL_MS = 200;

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

scenario('S27', 'One statement that takes 2 s runs while pipeline frames and client reads arrive', async () => {
    const count = calibrateLongStatement(STATEMENT_MS);
    const client = await connect(server);
    await fake.waitForSocket(60_000);
    const stream = await syncWhenReady(client);
    await waitForQuietLoop(server);

    // A frame's delay as seen from outside: from the fake sending it to a client receiving it from the server, which
    // relays a frame from the same socket event its handler runs from.
    const sentAt = new Map<string, number>();
    const receivedAt = new Map<string, number>();
    stream.socket.on('message', (data) => {
        const match = /not_s27_\d+/.exec(String(data));
        if (match && !receivedAt.has(match[0])) {
            receivedAt.set(match[0], performance.now());
        }
    });
    let sequence = 0;
    const before = server.logs().length;
    server.child.stdin.write(`statement ${count}\n`);
    const reads: Promise<unknown>[] = [];
    const busyUntil = performance.now() + STATEMENT_MS + 500;
    let nextRead = performance.now();
    while (performance.now() < busyUntil) {
        const id = `not_s27_${sequence++}`;
        sentAt.set(id, performance.now());
        // A cheap frame for upstream's handler: marking a notification as seen.
        fake.pushFrame({ type: 'see-notification', content: JSON.stringify(id) });
        if (performance.now() >= nextRead) {
            nextRead += READ_INTERVAL_MS;
            reads.push(client.rpc('db', 'getGpsTableSize'));
        }
        await new Promise((resolve) => setTimeout(resolve, FRAME_INTERVAL_MS));
    }
    await waitFor(() => /loop-monitor statement-(done|failed)/.test(server.logs().slice(before)), 120_000);
    // The statement really held the database for about the time it was sized for.
    const done = /loop-monitor statement-done ms=([\d.]+)/.exec(server.logs().slice(before));
    expect(done, server.logs().slice(before)).not.toBeNull();
    expect(Number(done[1])).toBeGreaterThanOrEqual(STATEMENT_MS * 0.75);
    await waitFor(() => [...sentAt.keys()].every((id) => receivedAt.has(id)), 60_000);
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await client.close();

    const delays = [...sentAt].map(([id, at]) => receivedAt.get(id) - at);
    const longest = longestLoopBlock(server.logs().slice(before));
    console.log(`S27 longest event-loop block: ${longest} ms; slowest frame: ${Math.max(...delays).toFixed(1)} ms`);
    expect(longest).not.toBeNull();
    expect(longest).toBeLessThan(LIMIT_MS);
    expect(Math.max(...delays)).toBeLessThan(FRAME_LIMIT_MS);
});
