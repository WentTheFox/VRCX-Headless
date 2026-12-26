import { resolve } from 'node:path';

import { configDefaults, defineConfig } from 'vitest/config';

import { headlessAliasPlugin } from './vite-alias-plugin.ts';

const repoRoot = resolve(import.meta.dirname, '..');

/** What every server suite shares; `vitest.integration.config.ts` builds on it too. */
export const baseConfig = defineConfig({
    // Vitest resolves through Vite, not through server/hooks.mts, so the alias
    // map is applied by a plugin instead. Both read server/aliases.ts, so the
    // two resolution paths cannot drift.
    plugins: [headlessAliasPlugin()],
    define: {
        NIGHTLY: JSON.stringify(false),
        WINDOWS: JSON.stringify(false),
        LINUX: JSON.stringify(false),
        VERSION: JSON.stringify('test')
    },
    test: {
        globals: true,
        environment: 'node',
        setupFiles: [resolve(import.meta.dirname, 'test/setup.ts')],
        // Several tests scan the whole `vrcx-patched/` tree or run many ingest seeds;
        // on a loaded machine they take over 5 s without the logic being slow.
        // The integration suite raises these further.
        testTimeout: 120_000,
        hookTimeout: 120_000,
        // A random order each run, so a test that leans on another's leftovers shows up.
        // Vitest prints the seed; `--sequence.seed=<n>` runs that order again.
        sequence: { shuffle: true },
        // They start the real server: `vitest.integration.config.ts` runs them.
        exclude: [...configDefaults.exclude, 'server/test/**/*.integration.test.ts'],
        root: repoRoot
    },
    resolve: {
        alias: {
            '@': resolve(repoRoot, 'vrcx-patched', 'src')
        }
    }
});

const PROTOCOL_TESTS = 'server/test/protocol/**/*.test.ts';

export default defineConfig({
    ...baseConfig,
    test: {
        ...baseConfig.test,
        // The wire contract's tests are a project of their own, so they can be
        // run alone (`--project protocol`). A project's include and exclude
        // add to the shared ones, so the shared config sets no include.
        projects: [
            {
                extends: true,
                test: { name: 'server', include: ['server/**/*.{test,spec}.ts'], exclude: [PROTOCOL_TESTS] }
            },
            { extends: true, test: { name: 'protocol', include: [PROTOCOL_TESTS] } }
        ]
    }
});
