import { describe, expect, it } from 'vitest';

import type { BenchmarkResult } from './environment.ts';
import { summaryTable } from './summary.ts';

const report = (benchmark: string, results: Record<string, unknown>[]): BenchmarkResult => ({
    benchmark,
    stage: 'pacer',
    thresholds: {},
    measuredAt: '2026-12-09T00:00:00.000Z',
    commit: null,
    node: '24.21.0',
    sqlite: '3.53.4',
    runner: { platform: 'linux', cpu: 'Test CPU', cores: 4, memoryGb: 16, ci: null },
    results
});

describe('benchmark summary', () => {
    it('lists one row per operation, with the versions and the machine', () => {
        const table = summaryTable([
            report('event-loop-blocks', [{ operation: 'burst', longestBlockMs: 102.4, durationMs: 2991 }]),
            report('frame-delay', [{ operation: 'frames-idle', p99Ms: 1.6, maxMs: 1.6 }])
        ]);
        expect(table).toContain('Node 24.21.0, SQLite 3.53.4, Test CPU (4 cores, 16 GB)');
        expect(table).toContain('| event-loop-blocks | pacer | burst | 102.4 |  |  | 2991 |');
        expect(table).toContain('| frame-delay | pacer | frames-idle |  | 1.6 | 1.6 |  |');
    });

    it('says so when there are no results', () => {
        expect(summaryTable([])).toBe('No benchmark results.\n');
    });
});
