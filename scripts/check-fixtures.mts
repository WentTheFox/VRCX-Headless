#!/usr/bin/env node
/**
 * Fails if a file under tests/fixtures/ looks like it holds a real person's data: a `usr_` id that is not one the
 * anonymiser makes, or a join or leave line naming someone other than `Player NNN`. Recorded logs go through
 * scripts/anonymise-vrchat-log.mts first; this catches one that skipped it, or a hand edit.
 *
 * Usage: `node scripts/check-fixtures.mts [dir]` (default tests/fixtures)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { FAKE_ID_PREFIX } from './anonymise-vrchat-log.mts';

const USER_ID = /usr_[0-9A-Za-z-]+/g;
const FAKE_USER_ID = new RegExp(`^usr_${FAKE_ID_PREFIX}[0-9a-f]{12}$`);
const JOIN_OR_LEAVE = /\] OnPlayer(?:Joined|Left) (.+?)(?: \(usr_[^)]*\))?$/;
const FAKE_NAME = /^Player \d{3,}$/;

/** Problems in one file's text, as `line N: ...`. */
export function findProblems(text: string): string[] {
    const problems = [];
    text.split(/\r?\n/).forEach((line, index) => {
        for (const [id] of line.matchAll(USER_ID)) {
            if (!FAKE_USER_ID.test(id)) {
                problems.push(`line ${index + 1}: user id ${id} is not an anonymised one`);
            }
        }
        const name = JOIN_OR_LEAVE.exec(line)?.[1];
        if (name !== undefined && !FAKE_NAME.test(name)) {
            problems.push(`line ${index + 1}: display name "${name}" is not of the form "Player NNN"`);
        }
    });
    return problems;
}

function* files(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            yield* files(path);
        } else if (entry.isFile()) {
            yield path;
        }
    }
}

export function main(argv: string[], io = { log: console.log, error: console.error }): number {
    const root = resolve(import.meta.dirname, '..');
    const dir = resolve(argv[0] ?? join(root, 'tests', 'fixtures'));
    let count = 0;
    let failed = false;
    for (const path of files(dir)) {
        count++;
        for (const problem of findProblems(readFileSync(path, 'utf8'))) {
            io.error(`${relative(root, path)} ${problem}`);
            failed = true;
        }
    }
    if (failed) {
        io.error('Fixtures must be synthetic or anonymised: run scripts/anonymise-vrchat-log.mts on recorded logs.');
        return 1;
    }
    io.log(`${count} fixture files checked: no real user ids or display names.`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv.slice(2));
}
