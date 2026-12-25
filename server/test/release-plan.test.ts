/**
 * The release planner decides MINOR/PATCH from changed files, not from commit
 * messages: a PR author does not have to know whether their change reaches the
 * server. These tests pin the classification (including the "when in doubt,
 * server" default) and run the CLI against throwaway git repositories, so the
 * version maths and the changelog sections are exercised against real history.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    classifyFile,
    classifyFiles,
    expandPatchFiles,
    formatEntry,
    groupUnits,
    mergePullRequestNumber,
    nextVersion,
    parseForkTag
} from '../scripts/release-plan.ts';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/release-plan.ts');
const temporaryDirs: string[] = [];

afterEach(() => {
    while (temporaryDirs.length > 0) {
        rmSync(temporaryDirs.pop(), { recursive: true, force: true });
    }
});

function write(dir, file, content) {
    const full = path.join(dir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
}

function makeRepo() {
    const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-release-plan-'));
    temporaryDirs.push(dir);
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'release-plan@example.test');
    git('config', 'user.name', 'Release Plan Test');
    git('config', 'commit.gpgsign', 'false');
    write(dir, 'vrcx/Version', '2026.11.14\n');
    write(dir, 'server/VERSION', '1.0\n');
    write(dir, 'README.md', '# test\n');
    git('add', '-A');
    git('commit', '-qm', 'Initial commit');
    git('tag', 'v20261114.1.0');

    const commit = (message) => {
        git('add', '-A');
        git('commit', '-qm', message);
    };
    return { dir, git, commit };
}

function plan(dir, ...args) {
    return planWith(dir, {}, ...args);
}

function planWith(dir, env, ...args) {
    const out = execFileSync(process.execPath, [SCRIPT, '--json', '--date', '2026-12-06', '--no-prs', ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, ...env }
    });
    return JSON.parse(out);
}

describe('classifyFile', () => {
    it('treats everything the server may load as a server change', () => {
        for (const file of [
            'server/src/db.ts',
            'server/Dockerfile',
            'src/stores/activity.js',
            'src/stores/settings/notifications.js',
            'src/services/database/feed.js',
            'src/shared/utils/zoom.js',
            'src/api/user.js',
            'src/coordinators/groupCoordinator.js',
            'src/localization/en.json',
            'package.json',
            'pnpm-lock.yaml'
        ]) {
            expect(classifyFile(file), file).toBe('server');
        }
    });

    it('treats the Vue app, the Electron shell and the .NET sidecar as client-only', () => {
        for (const file of [
            'src/components/StatusBar.vue',
            'src/views/Settings/components/Tabs/SystemTab.vue',
            'src/styles/globals.css',
            'src/app.js',
            'src-electron/main.js',
            'src-electron/zoom.js',
            'client-web/shims/app-api.ts',
            'Dotnet/AppApi/Electron/AppApiElectron.cs',
            'electron-builder.config.js',
            'custom_components/vrcx_headless/sensor.py',
            'custom_components/vrcx_headless/manifest.json',
            'hacs.json'
        ]) {
            expect(classifyFile(file), file).toBe('client');
        }
    });

    it('ignores docs, tests and release tooling', () => {
        for (const file of [
            'docs/release.md',
            'AGENTS.md',
            'CHANGELOG.md',
            'server/VERSION',
            'server/scripts/release-plan.ts',
            'server/test/release-plan.test.ts',
            'pyproject.toml',
            'tests/home_assistant/test_api.py',
            'src/stores/__tests__/activity.test.js',
            'src/views/PlayerList/__tests__/columns.test.js',
            '.github/workflows/release-plan.yaml',
            'build-scripts/rename-builds.js',
            'packaging/arch/PKGBUILD',
            'packaging/arch/release-assets'
        ]) {
            expect(classifyFile(file), file).toBe('none');
        }
    });

    it('classes wire modules as server changes even under client paths', () => {
        for (const file of [
            'shared/protocol/schemas.ts',
            'shared/link/link.ts',
            'client-web/shims/rpc-client.ts',
            'client-desktop/shims/agent-rpc.ts',
            'client-web/shims/database.ts',
            'client-desktop/shims/database.ts',
            'client-web/shims/settings-helpers.ts',
            'client-desktop/device/outbox.ts',
            'src-electron/serverConnection.js'
        ]) {
            expect(classifyFile(file), file).toBe('server');
        }
    });

    it('ignores the fork tooling the image never loads', () => {
        for (const file of [
            'scripts/coverage.mts',
            'scripts/git-hooks.mts',
            'tsconfig.json',
            'tsconfig.upstream-contract.json',
            'knip.json',
            '.dependency-cruiser.cjs',
            'server/vitest.config.ts',
            'server/vitest.integration.config.ts',
            'server/src/upstream/game-log.d.ts',
            'src/types/globals.d.ts',
            '.githooks/pre-push'
        ]) {
            expect(classifyFile(file), file).toBe('none');
        }
    });

    it("still counts upstream's Vite tsconfigs, which shape the client build", () => {
        for (const file of ['tsconfig.app.json', 'tsconfig.node.json', 'tsconfig.checkjs.json']) {
            expect(classifyFile(file), file).not.toBe('none');
        }
    });

    it('counts moving the vrcx pin as a server change', () => {
        expect(classifyFile('vrcx')).toBe('server');
    });

    it('ignores patches/series, which only changes with the patches it orders', () => {
        expect(classifyFile('patches/series')).toBe('none');
    });
});

describe('expandPatchFiles', () => {
    const patch = (...paths) => paths.map((p) => `diff --git a/${p} b/${p}\nindex 1..2 100644\n`).join('');

    it('maps a patch to the upstream paths it touches and an overlay file to its path', () => {
        const revs = { 'c1:patches/ui/a.patch': patch('src/components/A.vue', 'src-electron/main.js') };
        const files = expandPatchFiles(
            'c1',
            ['patches/ui/a.patch', 'overlay/src/stores/x.js', 'server/src/y.js'],
            (rev) => revs[rev] ?? null
        );
        expect(files).toEqual(['src/components/A.vue', 'src-electron/main.js', 'src/stores/x.js', 'server/src/y.js']);
        expect(classifyFiles(files)).toBe('server');
    });

    it('reads a deleted patch from the parent commit', () => {
        const revs = { 'c2^:patches/ui/gone.patch': patch('src/views/Gone.vue') };
        expect(expandPatchFiles('c2', ['patches/ui/gone.patch'], (rev) => revs[rev] ?? null)).toEqual([
            'src/views/Gone.vue'
        ]);
    });
});

describe('classifyFiles', () => {
    it('takes the strongest level a commit touches', () => {
        expect(classifyFiles(['src/components/A.vue', 'src/stores/a.js'])).toBe('server');
        expect(classifyFiles(['src/components/A.vue', 'docs/a.md'])).toBe('client');
        expect(classifyFiles(['docs/a.md', 'server/VERSION'])).toBe('none');
        expect(classifyFiles(['src/components/A.vue', 'vrcx'])).toBe('server');
    });
});

describe('nextVersion', () => {
    const last = parseForkTag('v20261114.12.0');

    it('bumps MINOR for a server change and PATCH for a client-only one', () => {
        expect(nextVersion({ last, vrcxVersion: '2026.11.14', level: 'server' })).toEqual({
            version: '20261114.13.0',
            bump: 'server'
        });
        expect(nextVersion({ last, vrcxVersion: '2026.11.14', level: 'client' })).toEqual({
            version: '20261114.12.1',
            bump: 'client'
        });
    });

    it('restarts at .1.0 when the VRCX base changed', () => {
        expect(nextVersion({ last, vrcxVersion: '2026.12.01', level: 'client' })).toEqual({
            version: '20261201.1.0',
            bump: 'major'
        });
    });

    it('releases nothing when only docs and tests changed', () => {
        expect(nextVersion({ last, vrcxVersion: '2026.11.14', level: 'none' })).toBeNull();
    });
});

describe('changelog entries', () => {
    const pr = {
        number: 26,
        title: 'Time-slice window.SQLite',
        url: 'https://github.com/WentTheFox/VRCX-Headless/pull/26',
        login: 'matty'
    };

    it('names the merged PR and links its author profile', () => {
        expect(formatEntry(pr)).toBe(
            '- Time-slice window.SQLite ([#26](https://github.com/WentTheFox/VRCX-Headless/pull/26)) by [@matty](https://github.com/matty)'
        );
    });

    it('collapses every commit of one PR into a single entry', () => {
        const units = groupUnits([
            { hash: 'a'.repeat(40), subject: 'One', level: 'client', pr },
            { hash: 'b'.repeat(40), subject: 'Two', level: 'server', pr },
            { hash: 'c'.repeat(40), subject: 'Direct push', level: 'client', pr: null }
        ]);
        expect(units).toHaveLength(2);
        expect(units[0]).toMatchObject({ number: 26, level: 'server' });
        expect(units[0].hashes).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
        expect(formatEntry(units[1] as any)).toBe('- Direct push (ccccccc)');
    });

    it('falls back to the commit when GitHub has no PR for it', () => {
        const units = groupUnits([{ hash: 'abcdef1234', subject: 'Direct', level: 'server', pr: null }]);
        expect(formatEntry(units[0] as any)).toBe('- Direct (abcdef1)');
    });
});

// Each test runs a dozen git commands; a loaded machine takes several seconds over the first.
describe('planning against a repository', { timeout: 30_000 }, () => {
    it('plans a PATCH when only client code changed', () => {
        const { dir, commit } = makeRepo();
        write(dir, 'src/components/StatusBar.vue', '<template />\n');
        commit('Make the status bar zoom work');

        const result = plan(dir);

        expect(result.hasChanges).toBe(true);
        expect(result.version).toBe('20261114.1.1');
        expect(result.bump).toBe('client');
        expect(result.client.map((unit) => unit.title)).toEqual(['Make the status bar zoom work']);
        expect(result.server).toEqual([]);
        expect(result.section).toContain('No server changes');
        expect(result.section).toContain('### Client-only changes');
    });

    it('plans a MINOR for anything the server executes, however it was written', () => {
        const { dir, commit } = makeRepo();
        // A prose commit subject used to mean nothing to release-please; the
        // changed file is what decides here.
        write(dir, 'src/stores/settings/notifications.js', 'export const voices = [];\n');
        commit('Only filter the TTS voice list on Linux hosts');

        const result = plan(dir);

        expect(result.version).toBe('20261114.2.0');
        expect(result.bump).toBe('server');
        expect(result.section).toContain('### Requires a server redeploy');
    });

    it('plans a MINOR for a wire module under a client path', () => {
        const { dir, commit } = makeRepo();
        write(dir, 'client-desktop/device/reader.ts', 'export {};\n');
        commit('Read the game log through the device reader');

        const result = plan(dir);

        expect(result.version).toBe('20261114.2.0');
        expect(result.bump).toBe('server');
    });

    it('releases nothing for tests and docs alone', () => {
        const { dir, commit } = makeRepo();
        write(dir, 'src/stores/__tests__/activity.test.js', 'it("x", () => {});\n');
        write(dir, 'docs/release.md', 'notes\n');
        commit('Add a test and some docs');

        const result = plan(dir);

        expect(result.hasChanges).toBe(false);
    });

    it('resets the counter on a new VRCX base and lists only changes made on it', () => {
        const { dir, commit } = makeRepo();
        write(dir, 'server/src/after-tag.js', 'export {};\n');
        commit('Unreleased fork change before the sync');
        write(dir, 'vrcx/Version', '2026.12.01\n');
        commit('Sync to VRCX 2026.12.01');
        write(dir, 'src/components/New.vue', '<template />\n');
        commit('Client change on the new base');

        const result = plan(dir);

        expect(result.version).toBe('20261201.1.0');
        expect(result.bump).toBe('major');
        expect(result.newBase).toBe('2026.12.01');
        expect(result.section).toContain('Based on VRCX 2026.12.01');
        // The pre-sync commit belongs to the old base and is not listed.
        expect(result.client.map((unit) => unit.title)).toEqual(['Client change on the new base']);
        expect(result.server).toEqual([]);
    });

    it('leaves commits that are in upstream out of the changelog', () => {
        const { dir, commit } = makeRepo();
        write(dir, 'src/components/FromUpstream.vue', '<template />\n');
        commit('Upstream client change');

        // A fake upstream containing everything so far, so that commit counts
        // as VRCX's rather than the fork's.
        const upstream = mkdtempSync(path.join(tmpdir(), 'vrcx-release-upstream-'));
        temporaryDirs.push(upstream);
        execFileSync('git', ['clone', '--quiet', '--bare', dir, upstream]);
        execFileSync('git', ['branch', '-m', 'main', 'master'], { cwd: upstream });

        write(dir, 'src/components/ForkOnly.vue', '<template />\n');
        commit('Fork-only client change');

        const excluded = planWith(dir, { VRCX_UPSTREAM_URL: upstream }, '--exclude-upstream');
        expect(excluded.client.map((unit) => unit.title)).toEqual(['Fork-only client change']);
        // The sync itself has no fork commit, so it is called out explicitly
        // and counts as a server change.
        expect(excluded.server.map((unit) => unit.title)).toEqual(['Sync upstream master (1 upstream commit)']);

        const notExcluded = plan(dir);
        expect(notExcluded.client.map((unit) => unit.title)).toEqual([
            'Upstream client change',
            'Fork-only client change'
        ]);
    });

    it('writes server/VERSION and CHANGELOG.md, and reads the section back', () => {
        const { dir, commit, git } = makeRepo();
        write(dir, 'src/components/StatusBar.vue', '<template />\n');
        commit('Client change');

        execFileSync(process.execPath, [SCRIPT, '--write', '--date', '2026-12-06', '--no-prs'], {
            cwd: dir,
            encoding: 'utf8'
        });

        expect(readFileSync(path.join(dir, 'server/VERSION'), 'utf8')).toBe('1.1\n');
        const changelog = readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
        expect(changelog.startsWith('# Changelog')).toBe(true);
        expect(changelog).toContain('## v20261114.1.1 (2026-12-06)');
        expect(changelog).toContain('- Client change (');

        const notes = execFileSync(process.execPath, [SCRIPT, '--notes', 'v20261114.1.1', '--no-prs'], {
            cwd: dir,
            encoding: 'utf8'
        });
        expect(notes).toContain('## v20261114.1.1 (2026-12-06)');
        expect(notes).toContain('- Client change');

        // A second release goes above the first one.
        write(dir, 'server/src/db.ts', 'export {};\n');
        commit('Server change for the next release');
        execFileSync(process.execPath, [SCRIPT, '--write', '--date', '2026-12-07', '--no-prs'], {
            cwd: dir,
            encoding: 'utf8'
        });
        const updated = readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
        expect(updated.indexOf('## v20261114.2.0')).toBeLessThan(updated.indexOf('## v20261114.1.1'));
        expect(readFileSync(path.join(dir, 'server/VERSION'), 'utf8')).toBe('2.0\n');
        expect(git('tag', '--list', 'v*')).toBe('v20261114.1.0');
    });
});

/**
 * The planner groups by the PR GitHub associates with a commit. A PR that was
 * closed before its merge has none (PR #29 in v20261114.15.0), so the merge
 * commit's standard subject is the fallback.
 */
describe('mergePullRequestNumber', () => {
    it('names the PR whose merge brought the commit in', () => {
        const { dir, git, commit } = makeRepo();
        git('checkout', '-q', '-b', 'fix/thing');
        write(dir, 'server/src/thing.js', 'export const x = 1;\n');
        commit('Fix the thing');
        const tip = git('rev-parse', 'HEAD');
        git('checkout', '-q', 'main');
        git('merge', '-q', '--no-ff', 'fix/thing', '-m', 'Merge pull request #29 from matty/fix/thing');

        expect(mergePullRequestNumber(tip, 'HEAD', dir)).toBe(29);
    });

    it('does not claim a direct commit that a later merge merely contains', () => {
        const { dir, git, commit } = makeRepo();
        write(dir, 'server/src/direct.js', 'export {};\n');
        commit('Direct commit on main');
        const direct = git('rev-parse', 'HEAD');
        git('checkout', '-q', '-b', 'fix/later');
        write(dir, 'server/src/later.js', 'export {};\n');
        commit('Later change');
        git('checkout', '-q', 'main');
        git('merge', '-q', '--no-ff', 'fix/later', '-m', 'Merge pull request #50 from matty/fix/later');

        expect(mergePullRequestNumber(direct, 'HEAD', dir)).toBeNull();
    });

    it('ignores a merge that does not name a pull request', () => {
        const { dir, git, commit } = makeRepo();
        git('checkout', '-q', '-b', 'fix/plain');
        write(dir, 'server/src/plain.js', 'export {};\n');
        commit('Plain change');
        const tip = git('rev-parse', 'HEAD');
        git('checkout', '-q', 'main');
        git('merge', '-q', '--no-ff', 'fix/plain', '-m', "Merge branch 'fix/plain'");

        expect(mergePullRequestNumber(tip, 'HEAD', dir)).toBeNull();
    });

    it('returns null for a commit that was never merged', () => {
        const { dir, git, commit } = makeRepo();
        git('checkout', '-q', '-b', 'fix/unmerged');
        write(dir, 'server/src/unmerged.js', 'export {};\n');
        commit('Unmerged change');
        const tip = git('rev-parse', 'HEAD');

        expect(mergePullRequestNumber(tip, 'main', dir)).toBeNull();
    });
});
