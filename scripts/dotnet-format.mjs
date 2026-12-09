#!/usr/bin/env node
/**
 * `dotnet format whitespace`, limited to the fork's own C# files.
 *
 * `dotnet format` has no ignore file (the C# counterpart of `.prettierignore`),
 * so run bare inside vrcx/ it reformats upstream's files too. Upstream does not
 * always ship its C# formatted, and reformatting it turns every later upstream
 * change into a patch conflict (AGENTS.md §2, invariant 7). Use this instead of
 * a bare `dotnet format`.
 *
 * The fork's C# files are the ones in this repository: overlay/ (copied into
 * vrcx/ by `pnpm run vrcx:apply`) and tests/dotnet/. Fork edits inside
 * upstream's C# files (the patches) are not checked by default: keep them in
 * the surrounding style by hand.
 *
 * Usage: `node scripts/dotnet-format.mjs [--check [--touched]]`
 *
 * --check verifies without writing. --touched (check only, never written) also
 * checks the upstream C# files a patch modifies, except UNFORMATTED_BY_DESIGN,
 * as they stand in vrcx/; CI's `format_c_sharp` job runs it. Upstream's own
 * files (which it ships unformatted) are not ours to reformat.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vrcxRoot = join(repoRoot, 'vrcx');
const check = process.argv.includes('--check');
const touched = process.argv.includes('--touched');
if (touched && !check) {
    console.error('--touched only checks: upstream files are never reformatted (AGENTS.md §2, invariant 7).');
    process.exit(2);
}

/**
 * Upstream files where a patch deliberately breaks the formatter: it wraps
 * upstream's lines in a block and leaves them at their old indentation, so the
 * patch stays small and keeps applying (invariant 7).
 */
const UNFORMATTED_BY_DESIGN = new Set([
    // The overlay loop body sits in a try/catch so an exception cannot kill the app.
    'Dotnet/Overlay/Electron/VRCXVRElectron.cs'
]);

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
    return execFileSync('git', args, { cwd, maxBuffer: 1 << 28 }).toString();
}

function lines(text) {
    return text.split('\n').filter(Boolean);
}

/** @param {string} cwd @param {string[]} files @param {boolean} verify */
function format(cwd, files, verify) {
    if (!files.length) {
        return 0;
    }
    const args = ['format', 'whitespace', '--folder', '--include', ...files];
    if (verify) {
        args.push('--verify-no-changes');
    }
    return spawnSync('dotnet', args, { cwd, stdio: 'inherit' }).status ?? 1;
}

const ours = lines(git(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.cs']));
let status = format(repoRoot, ours, check);
let count = ours.length;

if (touched) {
    const stale = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'vrcx-patches.mjs'), 'stale'], {
        stdio: 'inherit'
    });
    if (stale.status !== 0) {
        process.exit(2);
    }
    const pin = git(repoRoot, ['ls-files', '--stage', '--', 'vrcx']).split(' ')[1];
    const modified = lines(git(vrcxRoot, ['diff', '--name-only', '--diff-filter=M', pin, '--', '*.cs'])).filter(
        (path) => !UNFORMATTED_BY_DESIGN.has(path)
    );
    status ||= format(vrcxRoot, modified, true);
    count += modified.length;
}

const what = touched ? "the fork's and patched C# files" : "the fork's C# files";
if (status === 0) {
    console.log(`${count} of ${what} ${check ? 'are formatted' : 'formatted'}.`);
}
process.exit(status);
