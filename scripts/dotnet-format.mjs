#!/usr/bin/env node
/**
 * `dotnet format whitespace`, limited to the C# files the fork added.
 *
 * `dotnet format` has no ignore file (the C# counterpart of `.prettierignore`),
 * so run bare it reformats upstream's files too. Upstream does not always ship
 * its C# formatted, and reformatting it turns every later upstream edit into a
 * merge conflict (AGENTS.md §2, invariant 7). Use this instead of a bare
 * `dotnet format`. Upstream's own `format_c_sharp` CI job still runs on the
 * whole solution and is non-blocking; leave its findings in upstream's files
 * alone.
 *
 * A file is the fork's if it does not exist at the merge base of HEAD with
 * upstream's branch. Fork edits inside upstream's C# files are not checked:
 * keep them in the surrounding style by hand.
 *
 * Usage: `node scripts/dotnet-format.mjs [--check] [--upstream=<ref>]`
 *
 * --check verifies without writing. The ref defaults to $UPSTREAM_REF, then
 * `upstream/master`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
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
    .filter(([status]) => status === 'A')
    .map(([, path]) => path);
if (!files.length) {
    console.log('No fork-added C# files.');
    process.exit(0);
}

const args = ['format', 'whitespace', '--folder', '--include', ...files];
if (check) {
    args.push('--verify-no-changes');
}
const run = spawnSync('dotnet', args, { cwd: repoRoot, stdio: 'inherit' });
if (run.status === 0) {
    console.log(`${files.length} fork-added C# files ${check ? 'are formatted' : 'formatted'}.`);
}
process.exit(run.status ?? 1);
