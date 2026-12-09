/**
 * Figures the database gateway keeps about itself: how many statements wait
 * and run, how long they take, and the longest the main thread's event loop
 * was held. There is no health endpoint yet, so they are logged at `debug`
 * once a minute and read by the benchmarks (`gateway.stats()`).
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { clearInterval, setInterval } from 'node:timers';

import { log } from '../log.ts';
import type { Lane } from './scopes.ts';

/** How often the event-loop monitor is sampled and reset. */
const SAMPLE_MS = 1000;
/** How often the figures are logged. */
const LOG_MS = 60_000;

export type LaneFigures = {
    /** Statements answered */
    statements: number;
    /** Sum of the time from posting a statement to its reply */
    totalRunMs: number;
    /** The longest of those */
    maxRunMs: number;
    /** The longest a statement was held before it was posted */
    maxWaitMs: number;
    /** The longest event-loop block in a second in which this lane had a statement answered */
    maxBlockMs: number;
};

export type GatewayFigures = {
    /** Statements held by the gateway, not yet posted */
    queueDepth: number;
    /** Statements posted to the worker and not yet answered */
    inFlight: number;
    /** How long the oldest held background statement has waited: interactive work can starve it */
    oldestBackgroundWaitMs: number;
    /** The longest event-loop block seen, over any lane */
    maxBlockMs: number;
    lanes: Record<Lane, LaneFigures>;
};

/** What the gateway reports about its queue when asked. */
type Describe = { queueDepth: number; inFlight: number; oldestBackgroundWaitMs?: number };

function emptyLane(): LaneFigures {
    return { statements: 0, totalRunMs: 0, maxRunMs: 0, maxWaitMs: 0, maxBlockMs: 0 };
}

export class GatewayStats {
    #lanes: Record<Lane, LaneFigures> = { interactive: emptyLane(), background: emptyLane() };
    #maxBlockMs = 0;
    /** Lanes with a statement answered since the last sample */
    #activeLanes: Set<Lane> = new Set();
    #histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
    #sampleTimer: ReturnType<typeof setInterval> | null = null;
    #logTimer: ReturnType<typeof setInterval> | null = null;

    /** The clock statements are timed with. */
    readonly now: () => number;

    constructor({ now = () => performance.now() }: { now?: () => number } = {}) {
        this.now = now;
    }

    /** Starts the event-loop monitor and the once-a-minute log line. Timers do not keep the process alive. */
    start(describe: () => Describe) {
        if (this.#histogram !== null) {
            return;
        }
        this.#histogram = monitorEventLoopDelay({ resolution: 10 });
        this.#histogram.enable();
        this.#sampleTimer = setInterval(() => this.sample(), SAMPLE_MS);
        this.#sampleTimer.unref();
        this.#logTimer = setInterval(() => {
            const figures = this.snapshot(describe());
            log.debug('Database gateway', figures);
        }, LOG_MS);
        this.#logTimer.unref();
    }

    stop() {
        if (this.#sampleTimer !== null) {
            clearInterval(this.#sampleTimer);
            this.#sampleTimer = null;
        }
        if (this.#logTimer !== null) {
            clearInterval(this.#logTimer);
            this.#logTimer = null;
        }
        this.#histogram?.disable();
        this.#histogram = null;
    }

    /** Records one answered statement. */
    record(lane: Lane, runMs: number, waitMs: number) {
        const figures = this.#lanes[lane];
        figures.statements += 1;
        figures.totalRunMs += runMs;
        figures.maxRunMs = Math.max(figures.maxRunMs, runMs);
        figures.maxWaitMs = Math.max(figures.maxWaitMs, waitMs);
        this.#activeLanes.add(lane);
    }

    /**
     * Takes the longest event-loop block since the last sample and resets the
     * monitor. Public for tests; runs every second once started.
     *
     * @param blockMs For tests: the block to record instead of the monitor's
     */
    sample(blockMs?: number) {
        let block = blockMs;
        if (block === undefined && this.#histogram !== null) {
            // The histogram is in nanoseconds; 0 until a delay was measured.
            block = this.#histogram.count > 0 ? this.#histogram.max / 1e6 : 0;
            this.#histogram.reset();
        }
        block ??= 0;
        this.#maxBlockMs = Math.max(this.#maxBlockMs, block);
        for (const lane of this.#activeLanes) {
            this.#lanes[lane].maxBlockMs = Math.max(this.#lanes[lane].maxBlockMs, block);
        }
        this.#activeLanes.clear();
    }

    /** The figures so far. */
    snapshot({ queueDepth, inFlight, oldestBackgroundWaitMs = 0 }: Describe): GatewayFigures {
        return {
            queueDepth,
            inFlight,
            oldestBackgroundWaitMs,
            maxBlockMs: this.#maxBlockMs,
            lanes: { interactive: { ...this.#lanes.interactive }, background: { ...this.#lanes.background } }
        };
    }
}
