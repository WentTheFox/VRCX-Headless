#!/usr/bin/env node
/**
 * Coverage of the lines a change adds: the share of new, coverable lines that
 * a test runs. CI holds it to a higher bar than the overall coverage, so new
 * code is tested even where old code is not.
 *
 * Usage: `node scripts/check-coverage-delta.mts --base=<ref> --min=<percent> <coverage-final.json>...`
 *
 * - `--base`: the commit the change is measured from (a pull request's base, or the commit before a push). Lines that
 *   differ between its merge base with HEAD and HEAD count as changed.
 * - Outside vrcx-patched/, that is a plain `git diff`. Inside vrcx-patched/ (upstream plus the fork's patches and
 *   overlay/), the base's vrcx-patched/ is rebuilt from its pin, patches and overlay, and compared with vrcx-patched/
 *   as `pnpm run vrcx:apply` left it. Only lines that also differ from the current pin count, so moving the pin is
 *   measured on the fork's lines and not on code upstream wrote.
 * - The reports are Istanbul JSON (`--coverage.reporter=json`) from any number of suites; a line is covered if any suite
 *   ran it. A file counts only if a report lists it, so run the suites with `--coverage.include` covering the source
 *   folders, or a new file no test loads would not count at all.
 * - The suites' `include` patterns must name every extension the fork writes (`.ts`, `.mts`): a file whose extension is
 *   missing there is skipped here without a word.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const reports = args.filter((arg) => !arg.startsWith('--'));
const base = option('base');
const min = Number(option('min'));
if (!base || !Number.isFinite(min) || reports.length === 0) {
    console.error('Usage: node scripts/check-coverage-delta.mts --base=<ref> --min=<percent> <coverage-final.json>...');
    process.exit(2);
}

const root = resolve(import.meta.dirname, '..');
const vrcx = join(root, 'vrcx-patched');
const gitIn = (cwd, gitArgs, options = {}) =>
    execFileSync('git', gitArgs, { cwd, encoding: 'utf8', maxBuffer: 1 << 30, ...options });
const git = (gitArgs) => gitIn(root, gitArgs);
const rawGit = (gitArgs) => {
    try {
        return execFileSync('git', gitArgs, {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 1 << 30,
            stdio: ['ignore', 'pipe', 'ignore']
        });
    } catch {
        return null;
    }
};
const tryGit = (gitArgs) => rawGit(gitArgs)?.trim() ?? null;

/** Line numbers on the "+" side of a `git diff -U0`, per path. */
function addedLines(diff) {
    const lines = new Map();
    let file = null;
    for (const line of diff.split('\n')) {
        if (line.startsWith('+++ ')) {
            file = line === '+++ /dev/null' ? null : line.slice(6);
            if (file && !lines.has(file)) {
                lines.set(file, new Set());
            }
            continue;
        }
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunk && file) {
            const start = Number(hunk[1]);
            const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
            for (let n = start; n < start + count; n++) {
                lines.get(file).add(n);
            }
        }
    }
    return lines;
}

const baseCommit = tryGit(['merge-base', base, 'HEAD']);
if (!baseCommit) {
    console.error(`No merge base between ${base} and HEAD.`);
    process.exit(2);
}

// Outside vrcx-patched/: every changed line is the fork's.
const changed = addedLines(git(['diff', '-U0', '--no-renames', '--no-color', baseCommit, 'HEAD', '--', ':!vrcx']));

// Inside vrcx-patched/: the lines that differ from the pin, in the files that differ from it.
const stale = spawnSync(process.execPath, [join(root, 'scripts', 'vrcx-patches.mts'), 'stale'], { stdio: 'inherit' });
if (stale.status !== 0) {
    process.exit(2);
}
const pin = git(['ls-files', '--stage', '--', 'vrcx']).split(' ')[1];
const overlay = new Set(
    git(['ls-files', '--', 'overlay'])
        .split('\n')
        .filter(Boolean)
        .map((f) => f.slice('overlay/'.length))
);
const forkLines = addedLines(gitIn(vrcx, ['diff', '-U0', '--no-renames', '--no-color', pin, '--']));
for (const file of overlay) {
    const count = readFileSync(join(vrcx, file), 'utf8').split('\n').length;
    forkLines.set(file, new Set(Array.from({ length: count }, (_, i) => i + 1)));
}

/** Vrcx/ as `baseCommit` built it: file path -> contents, for `paths` only. */
function baseFiles(paths) {
    const files = new Map();
    const basePin = tryGit(['ls-tree', baseCommit, 'vrcx'])?.split(/\s+/)[2];
    if (!basePin) {
        // Before the submodule: upstream's files sat at the repository root.
        for (const path of paths) {
            const text = rawGit(['show', `${baseCommit}:${path}`]);
            if (text !== null) {
                files.set(path, text);
            }
        }
        return files;
    }
    const scratch = mkdtempSync(join(tmpdir(), 'vrcx-base-'));
    const tree = join(scratch, 'tree');
    try {
        spawnSync('git', ['fetch', '--quiet', 'origin', basePin], { cwd: vrcx });
        gitIn(vrcx, ['worktree', 'add', '--quiet', '--detach', tree, basePin]);
        const series = git(['show', `${baseCommit}:patches/series`])
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#'));
        const patchFiles = series.map((p, i) => {
            const file = join(scratch, `${String(i).padStart(4, '0')}.patch`);
            writeFileSync(
                file,
                execFileSync('git', ['show', `${baseCommit}:patches/${p}`], { cwd: root, maxBuffer: 1 << 28 })
            );
            return file;
        });
        if (patchFiles.length) {
            const identity = {
                GIT_AUTHOR_NAME: 'x',
                GIT_AUTHOR_EMAIL: 'x@x',
                GIT_COMMITTER_NAME: 'x',
                GIT_COMMITTER_EMAIL: 'x@x'
            };
            gitIn(tree, ['-c', 'core.autocrlf=false', 'am', '--quiet', '--3way', ...patchFiles], {
                env: { ...process.env, ...identity }
            });
        }
        for (const path of paths) {
            const fromOverlay = rawGit(['show', `${baseCommit}:overlay/${path}`]);
            if (fromOverlay !== null) {
                files.set(path, fromOverlay);
            } else if (existsSync(join(tree, path))) {
                files.set(path, readFileSync(join(tree, path), 'utf8'));
            }
        }
    } finally {
        spawnSync('git', ['worktree', 'remove', '--force', tree], { cwd: vrcx });
        rmSync(scratch, { recursive: true, force: true });
    }
    return files;
}

// Only files a report lists can count, so compare just those.
const coverage = new Map();
for (const report of reports) {
    const json = JSON.parse(readFileSync(report, 'utf8'));
    for (const [path, data] of Object.entries<any>(json)) {
        const file = relative(root, resolve(root, data.path ?? path)).replaceAll('\\', '/');
        const lines = coverage.get(file) ?? new Map();
        coverage.set(file, lines);
        for (const [id, location] of Object.entries<any>(data.statementMap)) {
            const line = location.start.line;
            lines.set(line, lines.get(line) === true || data.s[id] > 0);
        }
    }
}

const candidates = [...forkLines.keys()].filter((path) => coverage.has(`vrcx-patched/${path}`));
const before = baseFiles(candidates);
const scratch = mkdtempSync(join(tmpdir(), 'vrcx-delta-'));
try {
    for (const path of candidates) {
        for (const [side, text] of [
            ['a', before.get(path)],
            ['b', readFileSync(join(vrcx, path), 'utf8')]
        ]) {
            if (text === undefined) {
                continue;
            }
            mkdirSync(dirname(join(scratch, side, path)), { recursive: true });
            writeFileSync(join(scratch, side, path), text);
        }
    }
    mkdirSync(join(scratch, 'a'), { recursive: true });
    mkdirSync(join(scratch, 'b'), { recursive: true });
    const diff = spawnSync(
        'git',
        ['diff', '--no-index', '-U0', '--no-renames', '--no-color', '--ignore-cr-at-eol', 'a', 'b'],
        {
            cwd: scratch,
            encoding: 'utf8',
            maxBuffer: 1 << 30
        }
    ).stdout;
    // No-index paths read `b/<path>` after addedLines drops git's own `b/`.
    for (const [bPath, lines] of addedLines(diff)) {
        const path = bPath.replace(/^b\//, '');
        const fork = forkLines.get(path);
        changed.set(`vrcx-patched/${path}`, new Set([...lines].filter((line) => fork.has(line))));
    }
} finally {
    rmSync(scratch, { recursive: true, force: true });
}

let coverable = 0;
let covered = 0;
const missed = [];
for (const [file, lines] of changed) {
    const fileCoverage = coverage.get(file);
    if (!fileCoverage) {
        continue;
    }
    const uncovered = [];
    for (const line of lines) {
        if (!fileCoverage.has(line)) {
            continue;
        }
        coverable++;
        if (fileCoverage.get(line)) {
            covered++;
        } else {
            uncovered.push(line);
        }
    }
    if (uncovered.length) {
        missed.push([file, uncovered.toSorted((a, b) => a - b)]);
    }
}

/** 1,2,3,7 -> "1-3, 7" */
const ranges = (lines) =>
    lines
        .reduce((out, line) => {
            const last = out.at(-1);
            if (last && last[1] === line - 1) {
                last[1] = line;
            } else {
                out.push([line, line]);
            }
            return out;
        }, [])
        .map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`))
        .join(', ');

const from = `${base} (${baseCommit.slice(0, 8)})`;
if (coverable === 0) {
    console.log(`No coverable lines changed since ${from}.`);
    process.exit(0);
}
const percent = (covered / coverable) * 100;
console.log(`Changed-line coverage since ${from}: ${covered}/${coverable} = ${percent.toFixed(2)}% (minimum ${min}%).`);
if (missed.length) {
    console.log('Changed lines no test runs:');
    for (const [file, lines] of missed.toSorted(([a], [b]) => a.localeCompare(b))) {
        console.log(`  ${file}: ${ranges(lines)}`);
    }
}
if (percent < min) {
    console.error(`Changed-line coverage ${percent.toFixed(2)}% is below ${min}%: add tests for the lines above.`);
    process.exit(1);
}
