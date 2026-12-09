import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { anonymiseLog, main as anonymiseMain } from '../../scripts/anonymise-vrchat-log.mts';
import { findProblems, main as checkMain } from '../../scripts/check-fixtures.mts';

const KEY = Buffer.alloc(32, 7);
const REAL_ID = 'usr_4f76a584-9d4b-46f6-8209-8305eb683661';
const OTHER_ID = 'usr_032383a7-748c-4fb2-94e4-bcb928e5de6b';
const WORLD_ID = 'wrld_4432ea9b-729c-46e3-8eaf-846aa0a37fdd';

const line = (time: string, message: string) => `2026.02.14 ${time} Log        -  ${message}`;

// Made-up names in the shapes real logs have: multi-byte, spaces, brackets.
const RAW = [
    line('20:00:00', `User Authenticated: Rize♡ (${REAL_ID})`),
    line('20:00:01', `[Behaviour] Destination fetching: ${WORLD_ID}`),
    line('20:00:02', '[Behaviour] Entering Room: Cozy Treehouse'),
    line('20:00:02', `[Behaviour] Joining ${WORLD_ID}:12345~private(${REAL_ID})~nonce(D9298A536FEEEDDB)~region(eu)`),
    line('20:00:03', '[Behaviour] Joining or Creating Room: Cozy Treehouse'),
    line('20:00:04', `[Behaviour] OnPlayerJoined Rize♡ (${REAL_ID})`),
    line('20:00:05', `[Behaviour] OnPlayerJoined Night Owl (${OTHER_ID})`),
    line('20:00:06', '[Behaviour] OnPlayerJoined Bo'),
    line('20:00:07', '[Behaviour] Switching Night Owl to avatar Blue Fox [v2]'),
    line('20:00:08', "[Video Playback] Attempting to resolve URL 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'"),
    line('20:00:09', '[VRC Camera] Took screenshot to: C:\\Users\\Tea\\Pictures\\VRChat\\shot.png'),
    line('20:00:10', '[UdonBehaviour] Night Owl says hi to Rize♡ from 203.0.113.9'),
    line('20:00:11', `[Behaviour] OnPlayerLeft Night Owl (${OTHER_ID})`)
].join('\r\n');

describe('anonymise-vrchat-log', () => {
    const anonymised = anonymiseLog(RAW, { key: KEY });
    const lines = anonymised.split('\r\n');

    it('leaves no real id, name, URL path, nonce, IP or user folder behind', () => {
        for (const secret of [
            REAL_ID,
            OTHER_ID,
            WORLD_ID,
            'Rize',
            'Night Owl',
            'Cozy Treehouse',
            'Blue Fox',
            'dQw4w9WgXcQ',
            'D9298A536FEEEDDB',
            '203.0.113.9',
            'Tea'
        ]) {
            expect(anonymised).not.toContain(secret);
        }
        expect(findProblems(anonymised)).toEqual([]);
    });

    it('maps each id and name to the same fake every time it appears', () => {
        const fakeUser = /usr_00000000-0000-4000-8000-[0-9a-f]{12}/;
        const self = lines[0].match(fakeUser)[0];
        expect(lines[3]).toContain(`private(${self})`);
        expect(lines[5]).toBe(line('20:00:04', `[Behaviour] OnPlayerJoined Player 001 (${self})`));
        expect(lines[6]).toMatch(/OnPlayerJoined Player 002 \(usr_00000000-0000-4000-8000-[0-9a-f]{12}\)$/);
        expect(lines[12]).toContain('OnPlayerLeft Player 002 (');
        expect(lines[2]).toBe(line('20:00:02', '[Behaviour] Entering Room: World 001'));
        expect(lines[4]).toBe(line('20:00:03', '[Behaviour] Joining or Creating Room: World 001'));
        expect(lines[3]).toMatch(/^.*Joining wrld_00000000-0000-4000-8000-[0-9a-f]{12}:12345~private/);
        expect(lines[8]).toBe(line('20:00:07', '[Behaviour] Switching Player 002 to avatar Avatar 001'));
    });

    it('replaces names in free text and short names where a pattern finds them', () => {
        expect(lines[7]).toBe(line('20:00:06', '[Behaviour] OnPlayerJoined Player 003'));
        expect(lines[11]).toBe(line('20:00:10', '[UdonBehaviour] Player 002 says hi to Player 001 from 192.0.2.1'));
    });

    it('keeps URL hosts, line endings and the shape LogWatcher parses', () => {
        expect(lines[9]).toBe(
            line('20:00:08', "[Video Playback] Attempting to resolve URL 'https://www.youtube.com/'")
        );
        expect(lines[10]).toBe(
            line('20:00:09', '[VRC Camera] Took screenshot to: C:\\Users\\user\\Pictures\\VRChat\\shot.png')
        );
        expect(lines).toHaveLength(13);
        expect(anonymiseLog('a\nb\n', { key: KEY })).toBe('a\nb\n');
    });

    it('keeps the world and avatar names it is told to', () => {
        const kept = anonymiseLog(RAW, { key: KEY, keepNames: ['Cozy Treehouse', 'Blue Fox [v2]'] });
        expect(kept).toContain('Entering Room: Cozy Treehouse');
        expect(kept).toContain('to avatar Blue Fox [v2]');
        expect(kept).not.toContain('Night Owl');
    });

    it('uses a new key each run, so fakes cannot be matched across files', () => {
        const id = /usr_00000000-0000-4000-8000-[0-9a-f]{12}/;
        expect(anonymiseLog(RAW).match(id)[0]).not.toBe(anonymiseLog(RAW).match(id)[0]);
    });
});

describe('the anonymiser and fixture check on disk', () => {
    let dir: string;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const quiet = { log: () => {}, error: () => {} };

    it('writes an anonymised copy that passes the check, and refuses to overwrite its input', () => {
        dir = mkdtempSync(join(tmpdir(), 'vrchat-log-'));
        const rawDir = join(dir, 'raw');
        const cleanDir = join(dir, 'clean');
        mkdirSync(rawDir);
        mkdirSync(cleanDir);
        const input = join(rawDir, 'output_log_2026-02-14_20-00-00.txt');
        writeFileSync(input, RAW);
        expect(checkMain([rawDir], quiet)).toBe(1);

        expect(anonymiseMain([input, input], quiet)).toBe(2);
        expect(anonymiseMain([input], quiet)).toBe(2);
        expect(anonymiseMain([input, join(cleanDir, 'output_log_2026-02-14_20-00-00.txt')], quiet)).toBe(0);
        expect(checkMain([cleanDir], quiet)).toBe(0);
    });

    it('passes on the committed fixtures', () => {
        dir = mkdtempSync(join(tmpdir(), 'vrchat-log-'));
        expect(checkMain([], quiet)).toBe(0);
    });

    it('fails on a scratch copy with a real-looking id or name', () => {
        dir = mkdtempSync(join(tmpdir(), 'vrchat-log-'));
        const fixture = readFileSync(
            join(import.meta.dirname, '../../tests/fixtures/vrchat-logs/output_log_2026-02-14_19-58-02.txt'),
            'utf8'
        );
        writeFileSync(join(dir, 'with-id.txt'), fixture.replace('usr_00000000-0000-4000-8000-000000000002', REAL_ID));
        const errors = [];
        expect(checkMain([dir], { log: () => {}, error: (e) => errors.push(e) })).toBe(1);
        expect(errors[0]).toContain(`user id ${REAL_ID}`);

        expect(findProblems(line('20:00:00', '[Behaviour] OnPlayerLeft Night Owl'))).toEqual([
            'line 1: display name "Night Owl" is not of the form "Player NNN"'
        ]);
    });
});
