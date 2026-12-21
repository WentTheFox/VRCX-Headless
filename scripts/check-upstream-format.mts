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
 * "Upstream" is the pinned vrcx submodule commit; "ours" is vrcx-patched/'s working
 * tree after `pnpm run vrcx:apply` (the patches, plus overlay/ copied in).
 * Nothing is written.
 *
 * Usage: `node scripts/check-upstream-format.mts`
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vrcxRoot = join(repoRoot, 'vrcx-patched');
const oxfmtBin = join(repoRoot, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
const FORMATTED = /\.(c|m)?(j|t)sx?$|\.(vue|json|jsonc|css|scss|less|html|md|ya?ml)$/;

/** Runs git in vrcx-patched/; paths are relative to it. */
function git(args: string[]) {
    return execFileSync('git', args, { cwd: vrcxRoot, maxBuffer: 1 << 28 }).toString();
}

/**
 * Runs oxfmt on `text` as if it were `path`, ignoring `.prettierignore`.
 *
 * @param path Relative to vrcx-patched/, picks the parser and config overrides
 * @returns Null for a type oxfmt does not format
 */
function format(path: string, text: string): Promise<string | null> {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, [oxfmtBin, `--stdin-filepath=${path}`, `--ignore-path=${emptyIgnore}`], {
            cwd: vrcxRoot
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
 */
function changedLines(patch: string, side: 'new' | 'old'): Set<number> {
    const lines = new Set<number>();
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

function ranges(lines: Set<number>): string {
    const sorted = [...lines].toSorted((a, b) => a - b);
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

const stale = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'vrcx-patches.mts'), 'stale'], {
    stdio: 'inherit'
});
if (stale.status !== 0) {
    process.exit(2);
}
const base = execFileSync('git', ['ls-files', '--stage', '--', 'vrcx'], { cwd: repoRoot }).toString().split(' ')[1];

const scratch = mkdtempSync(join(tmpdir(), 'vrcx-upstream-format-'));
const emptyIgnore = join(scratch, 'empty-ignore');
writeFileSync(emptyIgnore, '');

const problems = [];
let checked = 0;

async function check(status: string, path: string) {
    const ours = readFileSync(join(vrcxRoot, path), 'utf8');
    const formatted = await format(path, ours);
    if (formatted === null) {
        return;
    }
    checked++;
    if (formatted === ours) {
        return;
    }
    if (status === 'A') {
        problems.push(`overlay/${path}: added by the fork, not formatted`);
        return;
    }
    const added = changedLines(git(['diff', '-U0', '--no-color', base, '--', path]), 'new');
    const dir = mkdtempSync(join(scratch, 'file-'));
    const oursPath = join(dir, 'ours');
    const formattedPath = join(dir, 'formatted');
    writeFileSync(oursPath, ours);
    writeFileSync(formattedPath, formatted);
    const run = spawnSync('git', ['diff', '--no-index', '-U0', '--no-color', oursPath, formattedPath], {
        cwd: vrcxRoot,
        maxBuffer: 1 << 28
    });
    const touched = changedLines(run.stdout.toString(), 'old');
    const ourBad = new Set([...touched].filter((line) => added.has(line)));
    if (ourBad.size) {
        problems.push(
            `vrcx-patched/${path}: lines ${ranges(ourBad)} are ours and not in upstream's format (pnpm run vrcx:which ${path})`
        );
    }
}

try {
    // Untracked: the overlay copies (and any new file not moved there yet).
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
            // Modified: an upstream file a patch touches. Added: the fork's, whole.
            return status === 'M' || status === 'A';
        });
    const workers = Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
        while (queue.length) {
            const [status, path] = queue.shift();
            // oxlint-disable-next-line eslint/no-await-in-loop -- each worker of the pool takes one file at a time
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
