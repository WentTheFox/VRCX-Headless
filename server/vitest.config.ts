import { resolve } from 'node:path';

import { configDefaults, defineConfig } from 'vitest/config';

import { headlessAliasPlugin } from './vite-alias-plugin.ts';

const repoRoot = resolve(import.meta.dirname, '..');

export default defineConfig({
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
        include: ['server/**/*.{test,spec}.ts'],
        // They start the real server: `vitest.integration.config.ts` runs them.
        exclude: [...configDefaults.exclude, 'server/test/**/*.integration.test.ts'],
        root: repoRoot
    },
    resolve: {
        alias: {
            '@': resolve(repoRoot, 'vrcx', 'src')
        }
    }
});
