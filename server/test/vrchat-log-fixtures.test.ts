import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { anonymiseLog, main as anonymiseMain } from '../../scripts/anonymise-vrchat-log.mts';
import { findGoldenProblems, findProblems, main as checkMain } from '../../scripts/check-fixtures.mts';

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

    it('never replaces a name inside the prefix, a tag or wording LogWatcher parses', () => {
        const raw = [
            line('20:00:00', '[Behaviour] OnPlayerJoined Video (usr_4f76a584-9d4b-46f6-8209-8305eb683661)'),
            line('20:00:01', '[Behaviour] OnPlayerJoined Joining (usr_032383a7-748c-4fb2-94e4-bcb928e5de6b)'),
            line('20:00:02', "[Video Playback] Attempting to resolve URL 'https://www.youtube.com/watch?v=x'"),
            line('20:00:03', '[Behaviour] Joining wrld_4432ea9b-729c-46e3-8eaf-846aa0a37fdd:1~region(eu)'),
            line('20:00:04', '[UdonBehaviour] Video says hi to Joining')
        ].join('\n');
        const out = anonymiseLog(raw, { key: KEY }).split('\n');
        expect(out[0]).toMatch(/OnPlayerJoined Player 001 \(usr_/);
        expect(out[2]).toBe(line('20:00:02', "[Video Playback] Attempting to resolve URL 'https://www.youtube.com/'"));
        expect(out[3]).toMatch(/\] Joining wrld_00000000-0000-4000-8000-[0-9a-f]{12}:1~region\(eu\)$/);
        expect(out[4]).toBe(line('20:00:04', '[UdonBehaviour] Player 001 says hi to Player 002'));
    });

    it('replaces Wine and Unix home folders, microphones, notification details, old ids, IPv6 and prnt_ ids', () => {
        const raw = [
            line('20:00:00', '[VRC Camera] Took screenshot to: Z:\\home\\alice\\Pictures\\VRChat\\a.png'),
            line('20:00:01', 'Loading /home/alice/.steam/config.vdf'),
            line('20:00:02', "[Always] uSpeak: SetInputDevice 0 (2 total) 'Alice AirPods'"),
            line('20:00:03', "[Always] uSpeak: SetInputDevice by name 'Alice AirPods' (2 total)"),
            line(
                '20:00:04',
                '[API] Received Notification: <Notification from username:Night Owl, sender user id:8JoV9XEdpo to of ' +
                    'type: invite, id: not_3a8f66eb-613c-4351-bee3-9980e6b5652c, created at: x, details: ' +
                    '{{worldId=wrld_4432ea9b-729c-46e3-8eaf-846aa0a37fdd:1~private(8JoV9XEdpo), worldName=Cozy Treehouse, ' +
                    'inviteMessage=meet me, at the door}}, type:invite, m seen:False, message: "hi Alice">'
            ),
            line('20:00:05', '[Behaviour] OnPlayerJoined Night Owl (8JoV9XEdpo)'),
            line('20:00:06', 'Connected to 2001:4860:4860::8888 and fe80::1ff:fe23:4567:890a'),
            line('20:00:07', 'Loaded prnt_4f76a584-9d4b-46f6-8209-8305eb683661')
        ].join('\n');
        const written = anonymiseLog(raw, { key: KEY });
        for (const secret of [
            'alice',
            'Alice',
            '8JoV9XEdpo',
            'Cozy Treehouse',
            'meet me',
            'at the door',
            'Night Owl',
            '4860',
            'fe80',
            'prnt_4f76'
        ]) {
            expect(written).not.toContain(secret);
        }
        const out = written.split('\n');
        expect(out[0]).toContain('Z:\\home\\user\\Pictures');
        expect(out[1]).toContain('/home/user/.steam');
        expect(out[2]).toContain("'Microphone 001'");
        expect(out[3]).toContain("'Microphone 001'");
        expect(out[4]).toMatch(/worldName=World 001, inviteMessage=message\}\}/);
        expect(out[4]).toMatch(/~private\(0000[0-9a-f]{6}\)/);
        expect(out[4]).toContain('message: "message">');
        expect(out[5]).toMatch(/OnPlayerJoined Player 001 \(0000[0-9a-f]{6}\)$/);
        expect(out[6]).toBe(line('20:00:06', 'Connected to 2001:db8::1 and 2001:db8::1'));
        expect(findProblems(written)).toEqual([]);
    });

    it('drops credentials from URLs and whole user folders with spaces in their names', () => {
        const raw = [
            line('20:00:00', "[Video Playback] Attempting to resolve URL 'https://alice:secret@example.com/video'"),
            line('20:00:01', '[VRC Camera] Took screenshot to: C:\\Users\\Alice Smith\\Pictures\\VRChat\\a.png'),
            line('20:00:02', 'Loading Z:\\home\\alice smith\\x and /home/alice smith/.steam and /Users/Alice Smith')
        ].join('\n');
        const out = anonymiseLog(raw, { key: KEY }).split('\n');
        expect(out[0]).toBe(line('20:00:00', "[Video Playback] Attempting to resolve URL 'https://example.com/'"));
        expect(out[1]).toContain('C:\\Users\\user\\Pictures');
        expect(out[2]).toBe(line('20:00:02', 'Loading Z:\\home\\user\\x and /home/user/.steam and /Users/user'));
        expect(out.join('\n')).not.toMatch(/alice|Alice|Smith|smith|secret/);
        expect(findProblems(out.join('\n'))).toEqual([]);
    });

    it('never merges two players when a real name looks like a fake one', () => {
        const raw = [
            line('20:00:00', `[Behaviour] OnPlayerJoined Alice (${REAL_ID})`),
            line('20:00:01', `[Behaviour] OnPlayerJoined Player 001 (${OTHER_ID})`),
            line('20:00:02', '[UdonBehaviour] Alice waves at Player 001')
        ].join('\n');
        const out = anonymiseLog(raw, { key: KEY }).split('\n');
        expect(out[0]).toMatch(/OnPlayerJoined Player 001 \(usr_/);
        expect(out[1]).toMatch(/OnPlayerJoined Player 002 \(usr_/);
        expect(out[2]).toBe(line('20:00:02', '[UdonBehaviour] Player 001 waves at Player 002'));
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
        expect(errors[0]).toContain(`id ${REAL_ID} is not an anonymised one`);

        expect(
            findProblems(
                [
                    line('20:00:00', 'User Authenticated: Night Owl (8JoV9XEdpo)'),
                    line('20:00:01', '[Behaviour] Switching Night Owl to avatar Avatar 001'),
                    line('20:00:02', '[Behaviour] Initialized PlayerAPI "Night Owl" is local'),
                    line('20:00:03', 'Saved C:\\Users\\Tea\\a.png'),
                    line('20:00:04', 'Saved C:\\Users\\user Smith\\a.png from https://bob:pw@example.com/')
                ].join('\n')
            )
        ).toEqual([
            'line 1: old-style user id 8JoV9XEdpo is not an anonymised one',
            'line 1: display name "Night Owl" is not of the form "Player NNN"',
            'line 2: display name "Night Owl" is not of the form "Player NNN"',
            'line 3: display name "Night Owl" is not of the form "Player NNN"',
            'line 4: user folder "Tea" in a path',
            'line 5: credentials in a URL (https://bob:pw@)',
            'line 5: user folder "user Smith" in a path'
        ]);
        expect(findProblems(line('20:00:00', '[Behaviour] OnPlayerLeft Night Owl'))).toEqual([
            'line 1: display name "Night Owl" is not of the form "Player NNN"'
        ]);
    });

    it('checks the player names in golden rows, which no log-line pattern sees', () => {
        const fakeId = 'usr_00000000-0000-4000-8000-000000000001';
        const rows = [
            ['a.txt', '2026-02-14T19:58:27', 'player-joined', 'Night Owl', fakeId],
            ['a.txt', '2026-02-14T19:58:28', 'player-joined', 'Player 001', fakeId],
            ['a.txt', '2026-02-14T19:58:29', 'player-left', 'Night Owl', fakeId],
            ['a.txt', '2026-02-14T19:58:30', 'avatar-change', 'Night Owl', 'Avatar 001'],
            ['a.txt', '2026-02-14T19:58:31', 'sticker-spawn', fakeId, 'Night Owl', 'inv_x'],
            ['a.txt', '2026-02-14T19:58:32', 'location', 'wrld_x', 'Night Owl World']
        ];
        expect(findGoldenProblems(JSON.stringify(rows))).toEqual([
            'row 1: display name "Night Owl" is not of the form "Player NNN"',
            'row 3: display name "Night Owl" is not of the form "Player NNN"',
            'row 4: display name "Night Owl" is not of the form "Player NNN"',
            'row 5: display name "Night Owl" is not of the form "Player NNN"'
        ]);
        expect(findGoldenProblems('{')[0]).toMatch(/^not valid JSON/);

        dir = mkdtempSync(join(tmpdir(), 'vrchat-log-'));
        writeFileSync(join(dir, 'a.expected.json'), JSON.stringify(rows.slice(0, 1)));
        const errors = [];
        expect(checkMain([dir], { log: () => {}, error: (e) => errors.push(e) })).toBe(1);
        expect(errors[0]).toContain('row 1: display name "Night Owl"');
    });
});
