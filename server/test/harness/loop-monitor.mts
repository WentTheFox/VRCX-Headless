/**
 * Test-only preload for `serve` (`--import`). Two jobs:
 *
 * - Reports the longest event-loop block in each quarter-second window on stderr, as `loop-monitor window-max-ms=<n>`.
 *   Periodic rather than on exit, because a child on Windows is killed, not stopped, and runs no exit handler. A test
 *   reads the lines written after its workload began (`longestLoopBlock`).
 * - Runs a burst on request: the line `burst <n>` on stdin issues n inserts through `window.SQLite`, the way upstream's
 *   loops do, all in one turn and without awaiting each, then writes `loop-monitor burst-done statements=<n>` once
 *   every one has finished. That is the load the time-slicer in front of `window.SQLite` exists for.
 * - Runs one long statement on request: the line `statement <n>` runs a recursive count to n through `window.SQLite`, one
 *   statement that holds SQLite (and, while SQLite runs on the event loop, the server) for as long as n takes, then
 *   writes `loop-monitor statement-done ms=<t>`.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

import { longStatementSql } from './long-statement.ts';

const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();

const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6;
    histogram.reset();
    process.stderr.write(`loop-monitor window-max-ms=${maxMs.toFixed(1)}\n`);
}, 250);
timer.unref();

async function burst(count: number) {
    const sqlite = (globalThis as any).SQLite;
    if (!sqlite) {
        process.stderr.write('loop-monitor burst-failed no window.SQLite yet\n');
        return;
    }
    await sqlite.ExecuteNonQuery('CREATE TABLE IF NOT EXISTS harness_burst (n INTEGER, at TEXT)');
    const pending = [];
    for (let n = 0; n < count; n++) {
        pending.push(
            sqlite.ExecuteNonQuery('INSERT INTO harness_burst (n, at) VALUES (@n, @at)', {
                '@n': n,
                '@at': new Date().toISOString()
            })
        );
    }
    await Promise.all(pending);
    process.stderr.write(`loop-monitor burst-done statements=${count}\n`);
}

async function statement(count: number) {
    const sqlite = (globalThis as any).SQLite;
    if (!sqlite) {
        process.stderr.write('loop-monitor statement-failed no window.SQLite yet\n');
        return;
    }
    const started = performance.now();
    await sqlite.Execute(longStatementSql(count));
    process.stderr.write(`loop-monitor statement-done ms=${(performance.now() - started).toFixed(1)}\n`);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
    const command = line.trim();
    const burstMatch = /^burst (\d+)$/.exec(command);
    if (burstMatch) {
        burst(Number(burstMatch[1])).catch((err) => process.stderr.write(`loop-monitor burst-failed ${err}\n`));
    }
    const statementMatch = /^statement (\d+)$/.exec(command);
    if (statementMatch) {
        statement(Number(statementMatch[1])).catch((err) =>
            process.stderr.write(`loop-monitor statement-failed ${err}\n`)
        );
    }
});
// Stdin must not keep a stopping server alive.
(process.stdin as any).unref?.();
