import { availableParallelism } from 'node:os';

import { configDefaults, defineConfig } from 'vitest/config';

import { baseConfig as base } from './vitest.config.ts';

/**
 * The tests that start the real `serve` (scenarios, boot tests), with the
 * ordinary suite's `define`, alias plugin and setup. Kept out of that suite,
 * whose CI job has ten minutes: each file here boots a server, which can take
 * two minutes on a runner. Each file has its own scratch directory and ports,
 * so files run side by side, one for every four cores so that servers do not
 * compete for the machine, and two at least (a CI runner).
 */
export default defineConfig({
    ...base,
    test: {
        ...base.test,
        include: ['server/test/**/*.integration.test.ts'],
        exclude: configDefaults.exclude,
        testTimeout: 300_000,
        hookTimeout: 300_000,
        pool: 'forks',
        maxWorkers: Math.max(2, Math.floor(availableParallelism() / 4))
    }
});
