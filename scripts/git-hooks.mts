#!/usr/bin/env node
/**
 * Local git hooks that run the checks CI would fail on, before the commit or
 * push leaves the machine. Not a second source of truth: every check here is
 * a script CI also runs (`.github/workflows/ci.yaml`, `fork-format.yaml`).
 *
 * Node scripts/git-hooks.mts install     point core.hooksPath at .githooks
 * node scripts/git-hooks.mts pre-commit  what `.githooks/pre-commit` runs
 * node scripts/git-hooks.mts pre-push    what `.githooks/pre-push` runs
 * node scripts/git-hooks.mts rebuild <hook> <args>
 * what the post-checkout, post-merge and
 * post-rewrite hooks run: `vrcx:apply`
 * when vrcx-patched/ has gone stale
 *
 * `pnpm install` runs `install` (root `prepare`), so a fresh checkout has the
 * hooks without a step to remember. Skip once with `git commit --no-verify` /
 * `git push --no-verify`; CI still runs everything.
 *
 * Pre-commit looks only at what is staged and runs just the matching checks
 * (a few seconds). pre-push repeats the quick ones, which also catches commits
 * made with `--no-verify`, and adds the test suites when the pushed files can
 * affect them. The test suites take minutes, so they are opt-in with
 * `VRCX_PUSH_TESTS=1` and otherwise left to CI. The browser tests are also
 * skipped, with a note, until Playwright's browsers are installed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const win = process.platform === 'win32';

function git(args: string[]) {
    const result = spawnSync('git', args, { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
}

const root = git(['rev-parse', '--show-toplevel']) || process.cwd();
process.chdir(root);

const JS = /\.(m?js|cjs|m?ts|vue)$/;
const FORMATTED = /\.(m?js|cjs|m?ts|vue|jsonc?|css|scss|html|md|ya?ml)$/;
const outsideUpstream = (file) => !file.startsWith('vrcx-patched/');

/**
 * A check: a name, the command CI runs, and the reason to run it. `pnpm` is a
 * .cmd shim on Windows, which needs a shell.
 */
export type Check = {
    name: string;
    cmd: string;
    args: string[];
    when: (files: string[]) => boolean;
    /** Why the check cannot run here, or null when it can: it is then skipped with that note, not failed. */
    skip?: () => string | null;
};

const CHECKS: Check[] = [
    {
        // First: the rest assume `vrcx-patched/` matches `patches/` and `overlay/`.
        // Also what catches an overlay file edited without its `vrcx-patched/` copy,
        // which `vrcx:export` would then overwrite.
        name: 'vrcx-patched/ is up to date',
        cmd: 'node',
        args: ['scripts/vrcx-patches.mts', 'stale'],
        when: (files) => files.some((f) => /^(overlay|patches)\//.test(f) || f === 'vrcx')
    },
    {
        name: 'format (oxfmt)',
        cmd: 'pnpm',
        args: ['run', 'format:check'],
        when: (files) => files.some((f) => outsideUpstream(f) && FORMATTED.test(f))
    },
    {
        name: 'lint (oxlint)',
        cmd: 'pnpm',
        args: ['run', 'lint'],
        when: (files) => files.some((f) => JS.test(f))
    },
    {
        name: 'typecheck (tsc)',
        cmd: 'pnpm',
        args: ['run', 'typecheck'],
        when: (files) =>
            files.some(
                (f) =>
                    /^(server|shared|client-web|client-desktop|scripts)\/.*\.m?ts$/.test(f) ||
                    f === 'tsconfig.json' ||
                    f === 'tsconfig.protocol.json'
            )
    },
    {
        // Upstream's JSDoc types against the facades. The client shims are in
        // it too, with the server files they import: upstream imports them,
        // and with upstream typed they are checked against it.
        name: 'facade check (tsc)',
        cmd: 'pnpm',
        args: ['run', 'typecheck:upstream'],
        when: (files) =>
            files.some(
                (f) =>
                    /^(overlay|patches|server\/src\/upstream|server\/test\/contract|client-web|client-desktop)\//.test(
                        f
                    ) ||
                    f === 'vrcx' ||
                    f === 'tsconfig.upstream-contract.json' ||
                    f === 'server/globals.d.ts' ||
                    f.startsWith('shared/')
            )
    },
    {
        name: 'fork lines in upstream files (oxfmt)',
        cmd: 'node',
        args: ['scripts/check-upstream-format.mts'],
        when: (files) => files.some((f) => /^(overlay|patches)\//.test(f) || f === 'vrcx')
    },
    {
        name: 'patch queue',
        cmd: 'node',
        args: ['scripts/vrcx-patches.mts', 'check'],
        when: (files) => files.some((f) => /^(overlay|patches)\//.test(f) || f === 'vrcx')
    },
    {
        name: 'fixtures hold no real user data',
        cmd: 'node',
        args: ['scripts/check-fixtures.mts'],
        when: (files) => files.some((f) => f.startsWith('tests/fixtures/') || f === 'scripts/check-fixtures.mts')
    },
    {
        name: 'C# format (dotnet format)',
        cmd: 'node',
        args: ['scripts/dotnet-format.mts', '--check'],
        when: (files) => files.some((f) => f.endsWith('.cs')) && hasCommand('dotnet')
    }
];

/** The test suites take minutes, so they run on push only with `VRCX_PUSH_TESTS=1`; CI always runs them. */
function slowSkipped(): string | null {
    return process.env.VRCX_PUSH_TESTS === '1' ? null : 'opt in with VRCX_PUSH_TESTS=1, CI runs it';
}

/** Whether Playwright's Chromium and Firefox are installed, which the browser tests launch. */
function browsersMissing(): string | null {
    const probe = spawnSync(
        'node',
        [
            '-e',
            "const fs = require('node:fs'); const { chromium, firefox } = require('@playwright/test');" +
                'process.exit([chromium, firefox].every((b) => { try { return fs.existsSync(b.executablePath()); }' +
                ' catch { return false; } }) ? 0 : 1);'
        ],
        { stdio: 'ignore', env: cleanEnv() }
    );
    return probe.status === 0
        ? null
        : "Playwright's browsers are not installed (`pnpm exec playwright install chromium firefox`), CI runs it";
}

/** Slower, so pre-push only. */
const PUSH_ONLY: Check[] = [
    {
        name: 'server tests',
        cmd: 'pnpm',
        args: ['run', 'test:server'],
        skip: slowSkipped,
        // The server suite also tests the client shims, the root scripts and
        // the patched upstream modules.
        when: (files) =>
            files.some(
                (f) => /^(server|shared|client-web|client-desktop|scripts|overlay|patches)\//.test(f) || f === 'vrcx'
            )
    },
    {
        name: 'app tests (~40s)',
        cmd: 'pnpm',
        args: ['test'],
        skip: slowSkipped,
        when: (files) =>
            files.some((f) => /^(overlay|patches|shared|client-web|client-desktop)\//.test(f) || f === 'vrcx')
    },
    {
        name: 'integration tests (real server, fake VRChat)',
        cmd: 'pnpm',
        args: ['run', 'test:integration'],
        skip: slowSkipped,
        when: (files) =>
            files.some((f) => /^(server|shared|client-web|client-desktop|overlay|patches)\//.test(f) || f === 'vrcx')
    },
    {
        // Builds the web client first. Needs the browsers once: `pnpm exec playwright install chromium firefox`.
        name: 'web client in a browser (build, then Chromium and Firefox)',
        cmd: 'pnpm',
        args: ['run', 'test:browser'],
        skip: () => slowSkipped() ?? browsersMissing(),
        when: (files) =>
            files.some(
                (f) =>
                    /^(server\/src|server\/test\/browser|server\/test\/harness|shared|client-web|overlay|patches)\//.test(
                        f
                    ) ||
                    f === 'vrcx' ||
                    f === 'playwright.config.ts'
            )
    }
];

/**
 * While a hook runs, git exports GIT_DIR / GIT_INDEX_FILE (relative paths)
 * for the repository being committed. A check that runs git inside `vrcx-patched/`
 * (the patch queue does) would inherit them and fail with "index file open
 * failed: Not a directory", so the checks run without them.
 */
function cleanEnv() {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
        if (/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/.test(name)) {
            delete env[name];
        }
    }
    return env;
}

function hasCommand(name: string) {
    return spawnSync(win ? 'where' : 'which', [name], { stdio: 'ignore' }).status === 0;
}

/**
 * Tooling the checks need. Missing means a fresh clone that has not run
 * `pnpm install` / `vrcx:apply` yet: say so and let the commit through
 * (CI remains the backstop) instead of failing with a confusing error.
 */
function missingSetup(): string | null {
    if (!existsSync(path.join(root, 'node_modules'))) {
        return 'node_modules is missing (run `pnpm install`)';
    }
    if (!existsSync(path.join(root, 'vrcx-patched', 'package.json'))) {
        return 'vrcx-patched/ is not checked out (run `pnpm run vrcx:apply`)';
    }
    return null;
}

/**
 * @returns True when everything that ran passed
 */
function run(checks: Check[], files: string[]): boolean {
    const missing = missingSetup();
    if (missing) {
        console.warn(`git hook: skipped, ${missing}. CI will run these checks instead.`);
        return true;
    }
    const failed = [];
    for (const check of checks.filter((c) => c.when(files))) {
        const skipped = check.skip?.() ?? null;
        if (skipped !== null) {
            console.log(`\n── ${check.name}: skipped, ${skipped}.`);
            continue;
        }
        console.log(`\n── ${check.name}: ${check.cmd} ${check.args.join(' ')}`);
        const result = spawnSync(check.cmd, check.args, {
            stdio: 'inherit',
            env: cleanEnv(),
            shell: win && check.cmd === 'pnpm'
        });
        if (result.status !== 0) {
            failed.push(check);
        }
    }
    if (failed.length > 0) {
        console.error(`\ngit hook: failed: ${failed.map((c) => c.name).join(', ')}.`);
        console.error(
            'Fix those (`pnpm run format` / `pnpm run lint:fix` fix most), or bypass once with --no-verify; CI will still run them.'
        );
        return false;
    }
    return true;
}

/**
 * Rebuilds a stale vrcx-patched/ after git changed the files it is built from.
 * Only one that was built before: a fresh clone or worktree is set up by hand.
 * Never fails the git command it follows.
 */
function rebuild(hook: string, args: string[]) {
    // post-checkout's third argument is 0 for a checkout of single files; an
    // amend rewrites a commit without changing any file.
    const irrelevant =
        (hook === 'post-checkout' && args[2] === '0') || (hook === 'post-rewrite' && args[0] === 'amend');
    if (irrelevant || !existsSync(path.join(root, 'vrcx-patched', '.git'))) {
        return;
    }
    const queue = (command: string, stdio: 'ignore' | 'inherit') =>
        spawnSync(process.execPath, [path.join(root, 'scripts', 'vrcx-patches.mts'), command], {
            env: cleanEnv(),
            stdio
        }).status;
    if (queue('stale', 'ignore') === 0) {
        return;
    }
    console.log('git hook: vrcx-patched/ is out of date, rebuilding it…');
    if (queue('apply', 'inherit') !== 0) {
        console.warn('git hook: vrcx-patched/ was not rebuilt. Deal with the above, then `pnpm run vrcx:apply`.');
    }
}

const [mode, ...hookArgs] = process.argv.slice(2);

if (mode === 'install') {
    // Not in CI, a tarball or a Docker build: only a real checkout gets hooks.
    if (process.env.CI || !existsSync(path.join(root, '.git')) || !existsSync(path.join(root, '.githooks'))) {
        process.exit(0);
    }
    if (git(['config', '--local', 'core.hooksPath']) !== '.githooks') {
        spawnSync('git', ['config', '--local', 'core.hooksPath', '.githooks']);
        console.log('git hooks: core.hooksPath = .githooks');
    }
} else if (mode === 'rebuild') {
    rebuild(hookArgs[0], hookArgs.slice(1));
} else if (mode === 'pre-commit') {
    const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).split('\n').filter(Boolean);
    // A staged submodule pointer shows up as the path `vrcx`.
    process.exit(run(CHECKS, staged) ? 0 : 1);
} else if (mode === 'pre-push') {
    // stdin: `<local ref> <local sha> <remote ref> <remote sha>` per ref.
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync(0, 'utf8').split('\n').filter(Boolean);
    const zero = /^0+$/;
    const files = new Set<string>();
    for (const line of lines) {
        const [, localSha, , remoteSha] = line.split(' ');
        if (zero.test(localSha)) {
            continue; // deleting a ref
        }
        // A new branch has no remote sha: compare with main instead.
        const base = zero.test(remoteSha) ? git(['merge-base', localSha, 'origin/main']) : remoteSha;
        const range = base ? `${base}..${localSha}` : localSha;
        for (const f of git(['diff', '--name-only', range]).split('\n').filter(Boolean)) {
            files.add(f);
        }
    }
    process.exit(run([...CHECKS, ...PUSH_ONLY], [...files]) ? 0 : 1);
} else {
    console.error('usage: node scripts/git-hooks.mts install|pre-commit|pre-push|rebuild');
    process.exit(2);
}
