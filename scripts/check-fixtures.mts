#!/usr/bin/env node
/**
 * Fails if a file under tests/fixtures/ looks like it holds a real person's data: an id the anonymiser did not make
 * (`usr_`, `wrld_` and the other prefixed ids, or an old 10-character user id), a player name other than `Player NNN`
 * where a line names a player (joins and leaves, sign-in, avatar switches and the rest the anonymiser knows), or a user
 * folder in a path other than `user`, or credentials in a URL. A golden `.expected.json` file's player-name fields are
 * held to the same `Player NNN` rule. Recorded logs go through
 * scripts/anonymise-vrchat-log.mts first; this catches one that skipped it, or a hand edit. It checks with the
 * anonymiser's own patterns.
 *
 * Usage: `node scripts/check-fixtures.mts [dir]` (default tests/fixtures)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    FAKE_ID_PREFIX,
    FAKE_LEGACY_ID,
    FAKE_USER_FOLDERS,
    ID,
    LEGACY_ID_PLACES,
    NAMED,
    URL_USERINFO,
    USER_FOLDERS
} from './anonymise-vrchat-log.mts';

const FAKE_ID = new RegExp(`^[a-z]+_${FAKE_ID_PREFIX}[0-9a-f]{12}$`);
const FAKE_PLAYER = /^Player \d{3,}$/;

/** Problems in one file's text, as `line N: ...`. */
export function findProblems(text: string): string[] {
    const problems = [];
    text.split(/\r?\n/).forEach((line, index) => {
        const at = `line ${index + 1}:`;
        for (const [id] of line.matchAll(ID)) {
            if (!FAKE_ID.test(id)) {
                problems.push(`${at} id ${id} is not an anonymised one`);
            }
        }
        for (const place of LEGACY_ID_PLACES) {
            for (const match of line.matchAll(place)) {
                if (!FAKE_LEGACY_ID.test(match[2])) {
                    problems.push(`${at} old-style user id ${match[2]} is not an anonymised one`);
                }
            }
        }
        for (const { pattern, kinds } of NAMED) {
            const match = pattern.exec(line);
            kinds.forEach((kind, group) => {
                const name = match?.[group + 1];
                if (kind === 'player' && name !== undefined && !FAKE_PLAYER.test(name)) {
                    problems.push(`${at} display name "${name}" is not of the form "Player NNN"`);
                }
            });
        }
        for (const [credentials] of line.matchAll(URL_USERINFO)) {
            problems.push(`${at} credentials in a URL (${credentials})`);
        }
        for (const folder of USER_FOLDERS) {
            for (const match of line.matchAll(folder)) {
                if (!FAKE_USER_FOLDERS.has(match[2])) {
                    problems.push(`${at} user folder "${match[2]}" in a path`);
                }
            }
        }
    });
    return problems;
}

/**
 * Where a golden row (`[file, time, type, ...fields]`, LogWatcher's shape) holds a player's display name: the raw-text
 * patterns above only know log lines, so a golden row's names are checked here.
 */
const GOLDEN_PLAYER_FIELD: Record<string, number> = {
    'player-joined': 3,
    'player-left': 3,
    'avatar-change': 3,
    'sticker-spawn': 4
};

/** Problems in a golden `.expected.json` file's rows, as `row N: ...`: player names that are not `Player NNN`. */
export function findGoldenProblems(text: string): string[] {
    let rows: unknown;
    try {
        rows = JSON.parse(text);
    } catch (err) {
        return [`not valid JSON (${err.message})`];
    }
    if (!Array.isArray(rows)) {
        return ['not an array of rows'];
    }
    const problems = [];
    rows.forEach((row, index) => {
        if (!Array.isArray(row)) {
            return;
        }
        const field = GOLDEN_PLAYER_FIELD[row[2]];
        const name = field === undefined ? undefined : row[field];
        if (typeof name === 'string' && name !== '' && !FAKE_PLAYER.test(name)) {
            problems.push(`row ${index + 1}: display name "${name}" is not of the form "Player NNN"`);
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
        const text = readFileSync(path, 'utf8');
        const golden = path.endsWith('.expected.json') ? findGoldenProblems(text) : [];
        for (const problem of [...findProblems(text), ...golden]) {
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
