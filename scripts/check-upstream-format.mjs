#!/usr/bin/env node
/**
 * Holds the fork's edits inside upstream-owned files to upstream's formatting
 * rules, without ever asking for upstream's own lines to be reformatted.
 *
 * `.prettierignore` keeps oxfmt (`pnpm run format`, `format:check`, editors)
 * off everything upstream owns: upstream does not always ship its own code
 * formatted, and reformatting it turns every later upstream edit into a merge
 * conflict (AGENTS.md §2, invariant 7). That alone would leave our own edits
 * in those files unchecked. This script checks them:
 *
 * - An upstream file we modified: oxfmt formats a copy with upstream's `oxfmt.config.mts`, and only the lines we added
 *   are compared. A line of upstream's that oxfmt would also change is not our concern and is ignored.
 * - A file we added under an ignored path (e.g. a new module in `src/`): it is ours, so the whole file must be formatted.
 *
 * "Upstream" is the merge base of HEAD with upstream's branch, compared with
 * the working tree. Nothing is written.
 *
 * Usage: `node scripts/check-upstream-format.mjs [--upstream=<ref>]`
 *
 * The ref defaults to $UPSTREAM_REF, then `upstream/master`. In CI, fetch
 * upstream first: `git fetch https://github.com/vrcx-team/VRCX.git master` and
 * pass `--upstream=FETCH_HEAD`.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const oxfmtBin = join(repoRoot, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
const FORMATTED = /\.(c|m)?(j|t)sx?$|\.(vue|json|jsonc|css|scss|less|html|md|ya?ml)$/;

const upstreamArg = process.argv.find((arg) => arg.startsWith('--upstream='));
const upstreamRef = upstreamArg?.slice('--upstream='.length) || process.env.UPSTREAM_REF || 'upstream/master';

/** @param {string[]} args */
function git(args) {
    return execFileSync('git', args, { cwd: repoRoot, maxBuffer: 1 << 28 }).toString();
}

/**
 * Runs oxfmt on `text` as if it were `path`, ignoring `.prettierignore`.
 *
 * @param {string} path Repo-relative, picks the parser and config overrides
 * @param {string} text
 * @returns {Promise<string | null>} Null for a type oxfmt does not format
 */
function format(path, text) {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, [oxfmtBin, `--stdin-filepath=${path}`, `--ignore-path=${emptyIgnore}`], {
            cwd: repoRoot
        });
        const out = [];
        const err = [];
        child.stdout.on('data', (chunk) => out.push(chunk));
        child.stderr.on('data', (chunk) => err.push(chunk));
        child.on('error', fail);
        child.on('close', (code) => {
            const stderr = Buffer.concat(err).toString();
            if (code === 0) {
                done(Buffer.concat(out).toString());
            } else if (stderr.includes('Unsupported file type')) {
                done(null);
            } else {
                fail(new Error(`oxfmt failed on ${path}: ${stderr.trim()}`));
            }
        });
        child.stdin.end(text);
    });
}

/**
 * Line numbers (1-based, in the "after" text) that `git diff -U0` reports as
 * added. With `side: 'old'`, the "before" lines it changes instead; an
 * insertion between two lines counts against both neighbours.
 *
 * @param {string} patch
 * @param {'new' | 'old'} side
 * @returns {Set<number>}
 */
function changedLines(patch, side) {
    const lines = new Set();
    for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
        const start = Number(side === 'new' ? match[3] : match[1]);
        const count = Number((side === 'new' ? match[4] : match[2]) ?? 1);
        if (count === 0) {
            lines.add(start);
            lines.add(start + 1);
        }
        for (let line = start; line < start + count; line++) {
            lines.add(line);
        }
    }
    return lines;
}

/** @param {Set<number>} lines @returns {string} */
function ranges(lines) {
    const sorted = [...lines].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < sorted.length; i++) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) {
            j++;
        }
        out.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
        i = j;
    }
    return out.join(', ');
}

let base;
try {
    base = git(['merge-base', 'HEAD', upstreamRef]).trim();
} catch {
    console.error(`Cannot find upstream ref "${upstreamRef}". Add the remote (AGENTS.md §6) or pass --upstream=<ref>.`);
    process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), 'vrcx-upstream-format-'));
const emptyIgnore = join(scratch, 'empty-ignore');
writeFileSync(emptyIgnore, '');

const problems = [];
let checked = 0;
// Top-level folders upstream has: a file the fork added inside one of them is
// ignored by `.prettierignore` too, but it is ours, so it is checked whole.
const upstreamFolders = new Set(git(['ls-tree', '-d', '--name-only', base]).split('\n').filter(Boolean));

/**
 * @param {string} status
 * @param {string} path
 */
async function check(status, path) {
    const ours = readFileSync(join(repoRoot, path), 'utf8');
    const formatted = await format(path, ours);
    if (formatted === null) {
        return;
    }
    checked++;
    if (formatted === ours) {
        return;
    }
    if (status === 'A') {
        problems.push(`${path}: added by the fork, not formatted (format a copy; .prettierignore skips this folder)`);
        return;
    }
    const added = changedLines(git(['diff', '-U0', '--no-color', base, '--', path]), 'new');
    const dir = mkdtempSync(join(scratch, 'file-'));
    const oursPath = join(dir, 'ours');
    const formattedPath = join(dir, 'formatted');
    writeFileSync(oursPath, ours);
    writeFileSync(formattedPath, formatted);
    const run = spawnSync('git', ['diff', '--no-index', '-U0', '--no-color', oursPath, formattedPath], {
        cwd: repoRoot,
        maxBuffer: 1 << 28
    });
    const touched = changedLines(run.stdout.toString(), 'old');
    const ourBad = new Set([...touched].filter((line) => added.has(line)));
    if (ourBad.size) {
        problems.push(`${path}: lines ${ranges(ourBad)} are ours and not in upstream's format`);
    }
}

try {
    // Untracked files too: a new file is checked before it is committed, not
    // first in CI.
    const untracked = git(['ls-files', '--others', '--exclude-standard'])
        .split('\n')
        .filter(Boolean)
        .map((path) => `A\t${path}`);
    const queue = [...git(['diff', '--name-status', '--no-renames', base, '--']).split('\n'), ...untracked]
        .filter(Boolean)
        .map((line) => line.split('\t'))
        .filter(([status, path]) => {
            if (!FORMATTED.test(path)) {
                return false;
            }
            // Modified: an upstream file. Added: only inside an upstream
            // folder; elsewhere `pnpm run format:check` covers it.
            return status === 'M' || (status === 'A' && path.includes('/') && upstreamFolders.has(path.split('/')[0]));
        });
    const workers = Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
        while (queue.length) {
            const [status, path] = queue.shift();
            await check(status, path);
        }
    });
    await Promise.all(workers);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}

if (problems.length) {
    console.error(`Fork edits in upstream-owned files that oxfmt would change (upstream base ${base.slice(0, 8)}):`);
    for (const problem of problems) {
        console.error(`  ${problem}`);
    }
    console.error(
        'Reformat only those lines, by hand or by formatting a copy; never reformat the rest of an upstream file.'
    );
    process.exit(1);
}
console.log(`${checked} files checked against upstream ${base.slice(0, 8)}: the fork's lines are formatted.`);
