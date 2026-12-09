#!/usr/bin/env node
/**
 * Runs both test suites with coverage and enforces the fork's floors: overall
 * coverage per suite, and changed-line coverage for the change being checked.
 * CI runs this (`.github/workflows/coverage.yaml`); run it locally the same way.
 *
 * Usage: `node scripts/coverage.mjs [--base=<ref>]`
 *
 * Without `--base` only the overall floors are checked. With it,
 * `scripts/check-coverage-delta.mjs` also checks the lines changed since
 * `<ref>` (only the fork's lines; see that script).
 *
 * Every source file counts, including ones no test loads (`--coverage.include`),
 * so a new untested file lowers both numbers instead of being invisible.
 * Upstream's vitest.config.js is not patched for any of this (AGENTS.md §2,
 * invariant 7): the include patterns and floors are passed on the command line.
 * The root suite runs inside vrcx/ (`pnpm run vrcx:apply` first).
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * Floors, set on 2026-12-09 about 1.5 points under the measured numbers
 * (root 23.65/23.44/20.31/18.80, server 57.63/56.96/59.35/51.04 for
 * lines/statements/branches/functions). Raise them as coverage grows; lower
 * one only with a reason in the commit.
 */
const suites = [
    {
        name: 'root',
        cwd: 'vrcx',
        config: 'vitest.config.js',
        include: ['src/**/*.{js,jsx,ts,vue}'],
        thresholds: { lines: 22, statements: 22, branches: 19, functions: 17 }
    },
    {
        name: 'server',
        cwd: '.',
        config: 'server/vitest.config.js',
        include: [
            'server/src/**/*.js',
            'server/scripts/**/*.js',
            'client-web/**/*.js',
            'client-desktop/**/*.js',
            // Its fork branches (WEB, Electron) are compiled out of the root
            // suite, which defines WINDOWS as true: server/test/interop-api.test.js.
            'vrcx/src/plugins/interopApi.js'
        ],
        thresholds: { lines: 56, statements: 55, branches: 57, functions: 49 }
    }
];

/** Changed lines must be covered at this rate: higher than either overall floor. */
const CHANGED_LINES_MIN = 70;

const root = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const node = (script, scriptArgs, cwd = root) =>
    spawnSync(process.execPath, [script, ...scriptArgs], { cwd, stdio: 'inherit' }).status;

let failed = false;
const reports = [];
for (const suite of suites) {
    const dir = join(root, 'coverage', suite.name);
    console.log(`\n== ${suite.name} suite`);
    const status = node(
        join(root, 'node_modules', 'vitest', 'vitest.mjs'),
        [
            'run',
            '--config',
            suite.config,
            '--coverage',
            '--coverage.provider=v8',
            `--coverage.reportsDirectory=${dir}`,
            '--coverage.reporter=json',
            '--coverage.reporter=text-summary',
            ...suite.include.map((pattern) => `--coverage.include=${pattern}`),
            ...Object.entries(suite.thresholds).map(([metric, min]) => `--coverage.thresholds.${metric}=${min}`)
        ],
        join(root, suite.cwd)
    );
    if (status !== 0) {
        console.error(`${suite.name} suite failed: a test, or coverage under ${JSON.stringify(suite.thresholds)}.`);
        failed = true;
    }
    reports.push(join(dir, 'coverage-final.json'));
}

const base = option('base');
if (base) {
    console.log('\n== changed lines');
    const status = node(join('scripts', 'check-coverage-delta.mjs'), [
        `--base=${base}`,
        `--min=${CHANGED_LINES_MIN}`,
        ...reports
    ]);
    failed ||= status !== 0;
}

process.exit(failed ? 1 : 0);
