/**
 * What every benchmark result records beside its figures: the versions and
 * the machine, since timings mean little without them.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';

export type BenchmarkResult = {
    benchmark: string;
    /** What stands between upstream's database calls and SQLite in the measured code. */
    stage: string;
    thresholds: Record<string, number>;
    measuredAt: string;
    commit: string | null;
    node: string;
    sqlite: string;
    runner: { platform: string; cpu: string; cores: number; memoryGb: number; ci: string | null };
    results: Record<string, unknown>[];
};

function commit(): string | null {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
    } catch {
        return null;
    }
}

export function environment(): Omit<BenchmarkResult, 'benchmark' | 'stage' | 'thresholds' | 'results'> {
    const cpus = os.cpus();
    return {
        measuredAt: new Date().toISOString(),
        commit: process.env.GITHUB_SHA ?? commit(),
        node: process.versions.node,
        sqlite: process.versions.sqlite,
        runner: {
            platform: `${os.platform()} ${os.release()} ${os.arch()}`,
            cpu: cpus[0]?.model.trim() ?? 'unknown',
            cores: cpus.length,
            memoryGb: Math.round(os.totalmem() / 1024 ** 3),
            ci: process.env.GITHUB_ACTIONS
                ? `${process.env.RUNNER_NAME ?? 'GitHub Actions'} (${process.env.RUNNER_OS ?? ''})`
                : null
        }
    };
}
