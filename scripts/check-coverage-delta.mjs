#!/usr/bin/env node
/**
 * Coverage of the lines a change adds: the share of new, coverable lines that
 * a test runs. CI holds it to a higher bar than the overall coverage, so new
 * code is tested even where old code is not.
 *
 * Usage: `node scripts/check-coverage-delta.mjs --base=<ref> --min=<percent>
 * [--upstream=<ref>] <coverage-final.json>...`
 *
 * - `--base`: the commit the change is measured from (a pull request's base, or the commit before a push). Lines that
 *   differ between its merge base with HEAD and HEAD count as changed.
 * - `--upstream`: upstream VRCX's master. Only lines that also differ from upstream count, so an upstream sync is
 *   measured on the fork's lines and not on code upstream wrote. Defaults to `upstream/master`; if that ref is missing,
 *   every changed line counts.
 * - The reports are Istanbul JSON (`--coverage.reporter=json`) from any number of suites; a line is covered if any suite
 *   ran it. A file counts only if a report lists it, so run the suites with `--coverage.include` covering the source
 *   folders, or a new file no test loads would not count at all.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const reports = args.filter((arg) => !arg.startsWith('--'));
const base = option('base');
const min = Number(option('min'));
if (!base || !Number.isFinite(min) || reports.length === 0) {
    console.error(
        'Usage: node scripts/check-coverage-delta.mjs --base=<ref> --min=<percent> [--upstream=<ref>] <coverage-final.json>...'
    );
    process.exit(2);
}

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const git = (gitArgs) => execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 });
const tryGit = (gitArgs) => {
    try {
        return git(gitArgs).trim();
    } catch {
        return null;
    }
};

/** HEAD's line numbers that differ from `from`, per repo-relative path. */
function addedLines(from) {
    const lines = new Map();
    let file = null;
    for (const line of git(['diff', '-U0', '--no-renames', '--no-color', from, 'HEAD', '--']).split('\n')) {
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
const changed = addedLines(baseCommit);

const upstreamRef = option('upstream') ?? 'upstream/master';
const upstreamBase = tryGit(['merge-base', upstreamRef, 'HEAD']);
const forkLines = upstreamBase ? addedLines(upstreamBase) : null;
if (!forkLines) {
    console.warn(`${upstreamRef} not found: counting every changed line, upstream's included.`);
}

/** Per repo-relative path: line -> covered, for every line a statement starts on. */
const coverage = new Map();
for (const report of reports) {
    const json = JSON.parse(readFileSync(report, 'utf8'));
    for (const [path, data] of Object.entries(json)) {
        const file = relative(root, resolve(root, data.path ?? path)).replaceAll('\\', '/');
        const lines = coverage.get(file) ?? new Map();
        coverage.set(file, lines);
        for (const [id, location] of Object.entries(data.statementMap)) {
            const line = location.start.line;
            lines.set(line, lines.get(line) === true || data.s[id] > 0);
        }
    }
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
        if (forkLines && !forkLines.get(file)?.has(line)) {
            continue;
        }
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
        missed.push([file, uncovered.sort((a, b) => a - b)]);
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
    for (const [file, lines] of missed.sort(([a], [b]) => a.localeCompare(b))) {
        console.log(`  ${file}: ${ranges(lines)}`);
    }
}
if (percent < min) {
    console.error(`Changed-line coverage ${percent.toFixed(2)}% is below ${min}%: add tests for the lines above.`);
    process.exit(1);
}
