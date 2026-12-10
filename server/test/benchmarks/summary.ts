/**
 * A Markdown table of benchmark results, for the benchmark job's summary:
 * one row per operation and run, from the JSON files each benchmark writes.
 *
 *     node server/test/benchmarks/summary.ts <results.json>...
 */
import { readFileSync } from 'node:fs';

import type { BenchmarkResult } from './environment.ts';

export function summaryTable(reports: BenchmarkResult[]): string {
    if (reports.length === 0) {
        return 'No benchmark results.\n';
    }
    const first = reports[0];
    const lines = [
        `Node ${first.node}, SQLite ${first.sqlite}, ${first.runner.cpu} (${first.runner.cores} cores, ${first.runner.memoryGb} GB)`,
        '',
        '| Benchmark | Measured against | Operation | Longest block (ms) | Frame delay p99 (ms) | Frame delay max (ms) | Total (ms) |',
        '| --- | --- | --- | --- | --- | --- | --- |'
    ];
    const cell = (value: unknown) => (typeof value === 'number' ? String(value) : '');
    for (const report of reports) {
        for (const result of report.results) {
            lines.push(
                `| ${report.benchmark} | ${report.stage} | ${typeof result.operation === 'string' ? result.operation : ''} | ${cell(result.longestBlockMs)} | ${cell(result.p99Ms)} | ${cell(result.maxMs)} | ${cell(result.durationMs ?? result.statementMs)} |`
            );
        }
    }
    return `${lines.join('\n')}\n`;
}

if (import.meta.main) {
    const reports = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, 'utf8')) as BenchmarkResult);
    process.stdout.write(summaryTable(reports));
}
