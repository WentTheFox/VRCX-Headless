/**
 * How long a VRChat pipeline frame waits while the database is busy: the real
 * `serve` against the fake VRChat, one statement that takes about 2 s (a
 * recursive count sized on this machine at start), pipeline frames every
 * 50 ms and client reads arriving meanwhile.
 *
 * The figure the database worker is accepted on is the time from a frame's
 * arrival at the server's socket to the start of its handler: under 100 ms,
 * even during the 2 s statement (docs/specs/single-owner-sync/09-tests.md,
 * "Measures"). The server has no hook that reports those two moments yet, so
 * this records the nearest thing it can see from outside: the time from the
 * fake sending a frame to a client receiving it from the server's stream. The
 * server relays a frame from the same socket event its handler runs from, so
 * a busy event loop delays both alike. It is the baseline the hook's figures
 * are later read against.
 *
 * The server runs on a copy of the large database: `--db`, else
 * `VRCX_LARGE_DATABASE` (the benchmark job's cached file), else one generated
 * first.
 *
 * It is a measurement, not a test: nothing here fails on a slow figure.
 *
 *     node server/test/benchmarks/frame-delay.bench.ts [--db=<large database>] [--out=<results.json>] [--statement-ms=2000]
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
    connect,
    generateLargeDatabase,
    LARGE_DATABASE_SEED,
    makeScratchDir,
    LOOP_MONITOR,
    longestLoopBlock,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    waitFor
} from '../harness/index.ts';
import { calibrateLongStatement } from '../harness/long-statement.ts';
import { environment, type BenchmarkResult } from './environment.ts';

const FRAME_DELAY_THRESHOLD_MS = 100;
const FRAME_INTERVAL_MS = 50;
const IDLE_FRAMES = 20;
const READ_INTERVAL_MS = 200;

const { values } = parseArgs({
    options: {
        db: { type: 'string' },
        out: { type: 'string' },
        'statement-ms': { type: 'string', default: '2000' }
    }
});
const statementMs = Number(values['statement-ms']);

const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) {
        return Number.NaN;
    }
    return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarise(delays: number[]) {
    const sorted = delays.toSorted((a, b) => a - b);
    const round = (value: number) => Number(value.toFixed(1));
    return {
        count: sorted.length,
        p50Ms: round(percentile(sorted, 50)),
        p99Ms: round(percentile(sorted, 99)),
        maxMs: round(sorted.at(-1) ?? Number.NaN)
    };
}

const count = calibrateLongStatement(statementMs);
console.log(`A recursive count to ${count} takes about ${statementMs} ms here`);

let database = values.db ?? process.env.VRCX_LARGE_DATABASE;
const generated = database ? null : makeScratchDir('vrcx-bench-frames-');
if (generated) {
    console.log('Generating the large database...');
    database = path.join(generated.dir, 'VRCX.sqlite3');
    await generateLargeDatabase({ seed: LARGE_DATABASE_SEED, path: database });
}

const fake = await startFakeVRChat();
const template = await prepareTemplateDatabase(fake, { database });
const server = await startServer({ template, preloads: [LOOP_MONITOR] });
let report: BenchmarkResult;
try {
    const client = await connect(server);
    const stream = await client.stream();
    await fake.waitForSocket(60_000);
    // Let boot's own work settle first: on the large database, the friend list the fake reports differs from the one
    // stored, and the server reconciles them. Wait for a quiet second, as the event-loop monitor reports it.
    await waitFor(async () => {
        const mark = server.logs().length;
        await idle(1_000);
        const longest = longestLoopBlock(server.logs().slice(mark));
        return longest !== null && longest < 20;
    }, 120_000);

    const sentAt = new Map<string, number>();
    const receivedAt = new Map<string, number>();
    stream.socket.on('message', (data) => {
        const match = /not_bench_\d+/.exec(String(data));
        if (match && !receivedAt.has(match[0])) {
            receivedAt.set(match[0], performance.now());
        }
    });
    let sequence = 0;
    const pushFrame = () => {
        const id = `not_bench_${sequence++}`;
        sentAt.set(id, performance.now());
        // A cheap frame for upstream's handler: marking a notification as seen.
        fake.pushFrame({ type: 'see-notification', content: JSON.stringify(id) });
        return id;
    };
    const delaysOf = async (ids: string[]) => {
        await waitFor(() => ids.every((id) => receivedAt.has(id)), 60_000);
        return ids.map((id) => receivedAt.get(id) - sentAt.get(id));
    };

    // Frames with nothing else running.
    const idleIds: string[] = [];
    for (let i = 0; i < IDLE_FRAMES; i++) {
        idleIds.push(pushFrame());
        await idle(FRAME_INTERVAL_MS);
    }
    const idleDelays = await delaysOf(idleIds);

    // Frames and client reads while the long statement runs.
    const before = server.logs().length;
    server.child.stdin.write(`statement ${count}\n`);
    const busyIds: string[] = [];
    const readTimes: number[] = [];
    const reads: Promise<void>[] = [];
    const busyUntil = performance.now() + statementMs + 500;
    let nextRead = performance.now();
    while (performance.now() < busyUntil) {
        busyIds.push(pushFrame());
        if (performance.now() >= nextRead) {
            nextRead += READ_INTERVAL_MS;
            const started = performance.now();
            reads.push(
                (async () => {
                    await client.rpc('db', 'getGpsTableSize');
                    readTimes.push(performance.now() - started);
                })()
            );
        }
        await idle(FRAME_INTERVAL_MS);
    }
    await waitFor(() => /loop-monitor statement-(done|failed)/.test(server.logs().slice(before)), 120_000);
    const done = /loop-monitor statement-done ms=([\d.]+)/.exec(server.logs().slice(before));
    if (!done) {
        throw new Error(`The long statement failed:\n${server.logs().slice(before)}`);
    }
    const busyDelays = await delaysOf(busyIds);
    await Promise.all(reads);
    // Two monitor windows, so the statement's own is reported.
    await idle(600);
    const longestBlockMs = longestLoopBlock(server.logs().slice(before));

    const results = [
        { operation: 'frames-idle', ...summarise(idleDelays) },
        {
            operation: 'frames-during-long-statement',
            statementMs: Number(done[1]),
            longestBlockMs,
            ...summarise(busyDelays),
            clientReads: summarise(readTimes)
        }
    ];
    for (const result of results) {
        console.log(JSON.stringify(result));
    }
    report = {
        benchmark: 'frame-delay',
        stage: 'pacer',
        thresholds: { frameDelayMs: FRAME_DELAY_THRESHOLD_MS },
        ...environment(),
        results
    };
    await client.close();
} finally {
    await server.stop();
    server.scratch.remove();
    template.scratch.remove();
    generated?.remove();
    await fake.close();
}

if (values.out) {
    writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Results written to ${values.out}`);
}
