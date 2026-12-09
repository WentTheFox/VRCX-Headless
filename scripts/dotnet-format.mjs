#!/usr/bin/env node
/**
 * `dotnet format whitespace`, limited to the C# files the fork added.
 *
 * `dotnet format` has no ignore file (the C# counterpart of `.prettierignore`),
 * so run bare it reformats upstream's files too. Upstream does not always ship
 * its C# formatted, and reformatting it turns every later upstream edit into a
 * merge conflict (AGENTS.md §2, invariant 7). Use this instead of a bare
 * `dotnet format`.
 *
 * A file is the fork's if it does not exist at the merge base of HEAD with
 * upstream's branch. Fork edits inside upstream's C# files are not checked by
 * default: keep them in the surrounding style by hand.
 *
 * Usage: `node scripts/dotnet-format.mjs [--check [--touched]] [--upstream=<ref>]`
 *
 * --check verifies without writing. --touched (check only, never written) also
 * checks the upstream C# files the fork modified, except UNFORMATTED_BY_DESIGN;
 * upstream's `format_c_sharp` job in ci.yaml runs it, because upstream's own
 * files (which it ships unformatted, its CI being manual-only) are not ours to
 * reformat. The ref defaults to $UPSTREAM_REF, then `upstream/master`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const touched = process.argv.includes('--touched');
if (touched && !check) {
    console.error('--touched only checks: upstream files are never reformatted (AGENTS.md §2, invariant 7).');
    process.exit(2);
}

/**
 * Upstream files where a fork edit deliberately breaks the formatter: it wraps
 * upstream's lines in a block and leaves them at their old indentation, so they
 * still merge (invariant 7).
 */
const UNFORMATTED_BY_DESIGN = new Set([
    // The overlay loop body sits in a try/catch so an exception cannot kill the app.
    'Dotnet/Overlay/Electron/VRCXVRElectron.cs'
]);
const upstreamArg = process.argv.find((arg) => arg.startsWith('--upstream='));
const upstreamRef = upstreamArg?.slice('--upstream='.length) || process.env.UPSTREAM_REF || 'upstream/master';

/** @param {string[]} args */
function git(args) {
    return execFileSync('git', args, { cwd: repoRoot, maxBuffer: 1 << 28 }).toString();
}

let base;
try {
    base = git(['merge-base', 'HEAD', upstreamRef]).trim();
} catch {
    console.error(`Cannot find upstream ref "${upstreamRef}". Add the remote (AGENTS.md §6) or pass --upstream=<ref>.`);
    process.exit(2);
}

const files = git(['diff', '--name-status', '--no-renames', base, '--', '*.cs'])
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([status, path]) => status === 'A' || (touched && status === 'M' && !UNFORMATTED_BY_DESIGN.has(path)))
    .map(([, path]) => path);
const what = touched ? 'fork-added or fork-modified C# files' : 'fork-added C# files';
if (!files.length) {
    console.log(`No ${what}.`);
    process.exit(0);
}

const args = ['format', 'whitespace', '--folder', '--include', ...files];
if (check) {
    args.push('--verify-no-changes');
}
const run = spawnSync('dotnet', args, { cwd: repoRoot, stdio: 'inherit' });
if (run.status === 0) {
    console.log(`${files.length} ${what} ${check ? 'are formatted' : 'formatted'}.`);
}
process.exit(run.status ?? 1);
