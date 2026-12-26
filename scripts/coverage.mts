#!/usr/bin/env node
/**
 * Runs both test suites with coverage and enforces the fork's floors: overall
 * coverage per suite, and changed-line coverage for the change being checked.
 * CI runs this (`.github/workflows/coverage.yaml`); run it locally the same way.
 *
 * Usage: `node scripts/coverage.mts [--base=<ref>]`
 *
 * Without `--base` only the overall floors are checked. With it,
 * `scripts/check-coverage-delta.mts` also checks the lines changed since
 * `<ref>` (only the fork's lines; see that script).
 *
 * Every source file counts, including ones no test loads (`--coverage.include`),
 * so a new untested file lowers both numbers instead of being invisible.
 * Upstream's vitest.config.js is not patched for any of this (AGENTS.md §2,
 * invariant 7): the include patterns and floors are passed on the command line.
 * The root suite runs inside vrcx-patched/ (`pnpm run vrcx:apply` first).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Floors, set on 2026-12-09 under the measured numbers (root
 * 24.41/24.18/21.07/19.32, server 70.52/70.09/68.04/64.71 for
 * lines/statements/branches/functions): about 1.5 points for the root suite,
 * and about 2.5 for the server suite over the fork's TypeScript, which moves
 * by about a point between runs. Raise them as coverage grows; lower one only
 * with a reason in the commit.
 */
const suites = [
    {
        name: 'root',
        cwd: 'vrcx-patched',
        config: 'vitest.config.js',
        // Upstream's tests are not all independent of each other: only the order of files is shuffled.
        flags: ['--sequence.shuffle.files'],
        include: ['src/**/*.{js,jsx,ts,vue}'],
        thresholds: { lines: 22, statements: 22, branches: 19, functions: 17 }
    },
    {
        name: 'server',
        cwd: '.',
        config: 'server/vitest.config.ts',
        include: [
            'server/src/**/*.ts',
            'server/scripts/**/*.ts',
            'server/*.ts',
            'server/*.mts',
            'client-web/**/*.ts',
            'client-desktop/**/*.ts',
            'scripts/**/*.{ts,mts}',
            'shared/**/*.ts',
            // Its fork branches (WEB, Electron) are compiled out of the root
            // suite, which defines WINDOWS as true: server/test/interop-api.test.ts.
            'vrcx-patched/src/plugins/interopApi.js'
        ],
        // Passing an exclude list replaces Vitest's defaults, so this one is
        // complete on its own.
        exclude: [
            '**/*.test.ts',
            'server/test/**',
            '**/*.d.ts',
            'server/vitest*.config.ts',
            // Command-line scripts that run only as their own process (from
            // package.json, the git hooks or CI), never imported by a test:
            // in-process coverage cannot see them, so an edit to one would
            // fail the changed-line check however it was tested. A script a
            // test imports stays measured.
            'scripts/check-client-bundle.ts',
            'scripts/check-coverage-delta.mts',
            'scripts/check-upstream-format.mts',
            'scripts/coverage.mts',
            'scripts/dotnet-format.mts',
            'scripts/git-hooks.mts',
            'scripts/vrcx-patches.mts',
            'server/scripts/check-update-tests.ts',
            'server/scripts/generate-openapi.ts'
        ],
        thresholds: { lines: 68, statements: 68, branches: 66, functions: 63 },
        // Per-folder floors, checked from the JSON report after the run:
        // Vitest's command line cannot carry a glob key reliably.
        folderFloors: [
            { folder: 'server/src/db/', lines: 80, branches: 80 },
            // The sync hub: every client's view of the server goes through it.
            { folder: 'server/src/sync/', lines: 80, branches: 80 },
            // The commit gate: a gap here is a row a client never sees, or one it sees twice.
            { folder: 'server/src/commit/', lines: 80, branches: 80 },
            // The device channel: a gap here is a desktop's game log lost or stored twice.
            { folder: 'server/src/device/', lines: 80, branches: 80 },
            // Device ingest and REST observation: a gap here is a row computed wrong, or a line lost.
            { folder: 'server/src/ingest/', lines: 80, branches: 80 },
            // The desktop's side of it: its outbox holds the only copy of a game start or stop.
            { folder: 'client-desktop/device/', lines: 80, branches: 80 },
            // The wire contract: both clients and the server depend on every line of it.
            { folder: 'shared/protocol/', lines: 90, branches: 90 }
        ]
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
            ...(suite.flags ?? []),
            '--coverage',
            '--coverage.provider=v8',
            `--coverage.reportsDirectory=${dir}`,
            '--coverage.reporter=json',
            '--coverage.reporter=text-summary',
            ...suite.include.map((pattern) => `--coverage.include=${pattern}`),
            ...(suite.exclude ?? []).map((pattern) => `--coverage.exclude=${pattern}`),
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

/** `covered` of `total` as a percentage; nothing to cover counts as fully covered. */
function percent(covered: number, total: number): number {
    return total === 0 ? 100 : (covered / total) * 100;
}

/**
 * Line and branch coverage of the files under `folder`, from an Istanbul
 * `coverage-final.json`. A line counts as covered when a statement starting on
 * it ran, as Istanbul's own line figure does.
 */
function folderCoverage(report: Record<string, any>, folder: string) {
    let lines = 0;
    let coveredLines = 0;
    let branches = 0;
    let coveredBranches = 0;
    let files = 0;
    for (const [file, data] of Object.entries(report)) {
        const path = relative(root, data.path ?? file).replaceAll('\\', '/');
        if (!path.startsWith(folder)) {
            continue;
        }
        files += 1;
        const hits = new Map<number, number>();
        for (const [id, location] of Object.entries<any>(data.statementMap)) {
            const line = location.start.line;
            hits.set(line, Math.max(hits.get(line) ?? 0, data.s[id]));
        }
        lines += hits.size;
        coveredLines += [...hits.values()].filter((count) => count > 0).length;
        for (const counts of Object.values<number[]>(data.b)) {
            branches += counts.length;
            coveredBranches += counts.filter((count) => count > 0).length;
        }
    }
    return { files, lines: percent(coveredLines, lines), branches: percent(coveredBranches, branches) };
}

/** Fails when a folder is under its floor, or when no file of it was measured. */
function checkFolderFloors(reportPath: string, floors: { folder: string; lines: number; branches: number }[]) {
    if (!existsSync(reportPath)) {
        console.error(`No coverage report at ${reportPath}; folder floors not checked.`);
        return false;
    }
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    let ok = true;
    for (const floor of floors) {
        const measured = folderCoverage(report, floor.folder);
        const summary =
            `${floor.folder}: lines ${measured.lines.toFixed(2)}% (floor ${floor.lines}), ` +
            `branches ${measured.branches.toFixed(2)}% (floor ${floor.branches}), ${measured.files} file(s)`;
        if (measured.files === 0 || measured.lines < floor.lines || measured.branches < floor.branches) {
            console.error(`Under the folder floor: ${summary}`);
            ok = false;
        } else {
            console.log(summary);
        }
    }
    return ok;
}

for (const [index, suite] of suites.entries()) {
    if (suite.folderFloors) {
        console.log(`\n== ${suite.name} folder floors`);
        failed = !checkFolderFloors(reports[index], suite.folderFloors) || failed;
    }
}

const base = option('base');
if (base) {
    console.log('\n== changed lines');
    const status = node(join('scripts', 'check-coverage-delta.mts'), [
        `--base=${base}`,
        `--min=${CHANGED_LINES_MIN}`,
        ...reports
    ]);
    failed ||= status !== 0;
}

process.exit(failed ? 1 : 0);
