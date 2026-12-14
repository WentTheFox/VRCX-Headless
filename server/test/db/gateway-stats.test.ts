/**
 * The gateway's own figures: statement times per lane and the longest
 * event-loop block.
 */
import { describe, expect, it } from 'vitest';

import { GatewayStats } from '../../src/db/gateway-stats.ts';

describe('GatewayStats', () => {
    it('sums and maximises statement times per lane', () => {
        const stats = new GatewayStats();
        stats.record('background', 5, 1);
        stats.record('background', 15, 30);
        stats.record('interactive', 2, 0);
        const figures = stats.snapshot({ queueDepth: 3, inFlight: 1 });
        expect(figures).toMatchObject({ queueDepth: 3, inFlight: 1 });
        expect(figures.lanes.background).toMatchObject({ statements: 2, totalRunMs: 20, maxRunMs: 15, maxWaitMs: 30 });
        expect(figures.lanes.interactive).toMatchObject({ statements: 1, totalRunMs: 2, maxRunMs: 2 });
    });

    it('charges a block to the lanes that had a statement answered in that second', () => {
        const stats = new GatewayStats();
        stats.record('interactive', 1, 0);
        stats.sample(80);
        stats.record('background', 1, 0);
        stats.sample(20);
        stats.sample(300);
        const figures = stats.snapshot({ queueDepth: 0, inFlight: 0 });
        expect(figures.maxBlockMs).toBe(300);
        expect(figures.lanes.interactive.maxBlockMs).toBe(80);
        expect(figures.lanes.background.maxBlockMs).toBe(20);
    });

    it('reads the event-loop monitor once started, until stopped', async () => {
        const stats = new GatewayStats();
        stats.start(() => ({ queueDepth: 0, inFlight: 0 }));
        // A second start keeps the first monitor.
        stats.start(() => ({ queueDepth: 0, inFlight: 0 }));
        try {
            // Let the monitor's own timer start before holding the loop.
            await new Promise((resolve) => setTimeout(resolve, 30));
            const until = Date.now() + 100;
            while (Date.now() < until) {
                // Hold the loop so the monitor sees a delay.
            }
            await new Promise((resolve) => setTimeout(resolve, 30));
            stats.sample();
            expect(stats.snapshot({ queueDepth: 0, inFlight: 0 }).maxBlockMs).toBeGreaterThan(50);
        } finally {
            stats.stop();
            stats.stop();
        }
        // Stopped: a sample with no monitor records nothing new.
        stats.sample();
    });
});
