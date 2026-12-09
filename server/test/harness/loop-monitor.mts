/**
 * Test-only preload for `serve` (`--import`): reports the longest event-loop
 * block in each quarter-second window on stderr, as
 * `loop-monitor window-max-ms=<n>`. Periodic rather than on exit, because a
 * child on Windows is killed, not stopped, and runs no exit handler. A test
 * reads the lines written after its workload began (`longestBlockSince`).
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();

const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6;
    histogram.reset();
    process.stderr.write(`loop-monitor window-max-ms=${maxMs.toFixed(1)}\n`);
}, 250);
timer.unref();
