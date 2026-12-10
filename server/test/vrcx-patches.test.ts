import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '..', '..', 'scripts', 'vrcx-patches.mts');

// A hook or a parent git can set GIT_DIR and friends, which would point the
// fixture's git commands at the real repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

let root: string;

function run(cwd: string, cmd: string, args: string[]) {
    const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
    return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

function git(cwd: string, ...args: string[]) {
    const res = run(cwd, 'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args]);
    if (res.code !== 0) {
        throw new Error(`git ${args.join(' ')}: ${res.out}`);
    }
    return res.out.trim();
}

function queue(command: string, ...args: string[]) {
    return run(root, process.execPath, [join(root, 'scripts', 'vrcx-patches.mts'), command, ...args]);
}

function write(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
}

const read = (path: string) => readFileSync(join(root, path), 'utf8');

/** Commits an edit to an upstream file in vrcx/, as a labelled patch. */
function commitPatch() {
    write('vrcx/src/upstream.js', 'export const upstream = 2;\n');
    git(
        join(root, 'vrcx'),
        'commit',
        '--quiet',
        '-am',
        'Change the upstream value\n\nThe fork needs a different value.\n\nPatch-Topic: other-features\nPatch-Name: upstream-value'
    );
}

beforeEach(() => {
    // A copy of the script, so its root is a scratch repository with a vrcx/ of its own.
    root = mkdtempSync(join(tmpdir(), 'vrcx-patches-test-'));
    mkdirSync(join(root, 'scripts'));
    copyFileSync(script, join(root, 'scripts', 'vrcx-patches.mts'));
    git(root, 'init', '--quiet');
    write('vrcx/src/upstream.js', 'export const upstream = 1;\n');
    git(join(root, 'vrcx'), 'init', '--quiet');
    git(join(root, 'vrcx'), 'add', '.');
    git(join(root, 'vrcx'), 'commit', '--quiet', '-m', 'upstream');
    const sha = git(join(root, 'vrcx'), 'rev-parse', 'HEAD');
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${sha},vrcx`);
    mkdirSync(join(root, 'patches'));
    write('overlay/src/fork.js', 'export const fork = 1;\n');
    // Export writes the empty series, so patches/ is what export would write.
    for (const command of ['apply', 'export']) {
        const res = queue(command);
        if (res.code !== 0) {
            throw new Error(`vrcx:${command} failed in the fixture: ${res.out}`);
        }
    }
}, 60_000);

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

// Each test starts several git and node processes, which are slow when the
// whole suite runs at once.
describe('vrcx-patches export and overlay edits', { timeout: 60_000 }, () => {
    it('keeps an edit made in overlay/ and copies it into vrcx/', () => {
        write('overlay/src/fork.js', 'export const fork = 2;\n');
        commitPatch();

        const exported = queue('export');
        expect(exported.code, exported.out).toBe(0);
        expect(read('overlay/src/fork.js')).toBe('export const fork = 2;\n');
        expect(read('vrcx/src/fork.js')).toBe('export const fork = 2;\n');
        expect(existsSync(join(root, 'patches', 'other-features', 'upstream-value.patch'))).toBe(true);

        const applied = queue('apply');
        expect(applied.code, applied.out).toBe(0);
        expect(queue('stale').code).toBe(0);
    });

    it('lets apply copy in an edit made only in overlay/', () => {
        write('overlay/src/fork.js', 'export const fork = 2;\n');

        const applied = queue('apply');
        expect(applied.code, applied.out).toBe(0);
        expect(read('vrcx/src/fork.js')).toBe('export const fork = 2;\n');
    });

    it('exports an edit made to the vrcx/ copy back to overlay/', () => {
        write('vrcx/src/fork.js', 'export const fork = 3;\n');
        commitPatch();

        const exported = queue('export');
        expect(exported.code, exported.out).toBe(0);
        expect(exported.out).toContain('overlay/src/fork.js updated from vrcx/');
        expect(read('overlay/src/fork.js')).toBe('export const fork = 3;\n');

        const applied = queue('apply');
        expect(applied.code, applied.out).toBe(0);
    });

    it('refuses to export when both sides were edited, naming the file', () => {
        write('overlay/src/fork.js', 'export const fork = 2;\n');
        write('vrcx/src/fork.js', 'export const fork = 3;\n');
        commitPatch();

        const exported = queue('export');
        expect(exported.code).toBe(1);
        expect(exported.out).toContain('src/fork.js');
        expect(read('overlay/src/fork.js')).toBe('export const fork = 2;\n');
        expect(read('vrcx/src/fork.js')).toBe('export const fork = 3;\n');
        expect(existsSync(join(root, 'patches', 'other-features'))).toBe(false);

        const applied = queue('apply');
        expect(applied.code).toBe(1);
        expect(applied.out).toContain('were both edited');
    });

    it('takes a conflict resolved by hand as the new baseline for the next edit', () => {
        write('overlay/src/fork.js', 'export const fork = 2;\n');
        write('vrcx/src/fork.js', 'export const fork = 3;\n');
        commitPatch();
        expect(queue('export').code).toBe(1);

        // Resolved: both sides now hold the same text.
        write('overlay/src/fork.js', 'export const fork = 3;\n');
        const resolved = queue('export');
        expect(resolved.code, resolved.out).toBe(0);

        write('overlay/src/fork.js', 'export const fork = 4;\n');
        const next = queue('export');
        expect(next.code, next.out).toBe(0);
        expect(read('vrcx/src/fork.js')).toBe('export const fork = 4;\n');

        write('vrcx/src/fork.js', 'export const fork = 5;\n');
        const back = queue('export');
        expect(back.code, back.out).toBe(0);
        expect(read('overlay/src/fork.js')).toBe('export const fork = 5;\n');
    });
});
