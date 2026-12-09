import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { copyDatabase } from '../scripts/gamelog-replay-copy.ts';

import {
    diffTable,
    locationKey,
    summarise,
    summaryMarkdown,
    type ReplayFacts,
    type Row
} from '../scripts/gamelog-replay-diff.ts';

const WORLD = 'wrld_00000000-0000-4000-8000-0000000000a1:10001~region(eu)';
const QUEST_WORLD = 'wrld_00000000-0000-4000-8000-0000000000a2:20002~region(eu)';

function facts(overrides: Partial<ReplayFacts> = {}): ReplayFacts {
    return {
        closeTimes: new Set(['2026-02-14T21:44:17.000Z']),
        locationLines: new Set([locationKey('2026-02-14T19:58:24.000Z', WORLD)]),
        closedLocations: new Set([locationKey('2026-02-14T21:30:09.000Z', WORLD)]),
        closeWindowMs: 5 * 60 * 1000,
        ...overrides
    };
}

function joinLeave(createdAt: string, type: string, displayName: string, time = 0): Row {
    return { id: 1, created_at: createdAt, type, display_name: displayName, location: WORLD, user_id: '', time };
}

function location(createdAt: string, where: string, time = 0): Row {
    return { id: 1, created_at: createdAt, location: where, world_id: '', world_name: 'World', time, group_name: '' };
}

function classes(differences: { class: string }[]) {
    return differences.map((difference) => difference.class).toSorted((a, b) => a.localeCompare(b));
}

describe('game-log replay comparison', () => {
    it('calls rows with the same key and columns equal, whatever their ids', () => {
        const reference = [joinLeave('2026-02-14T19:58:30.000Z', 'OnPlayerJoined', 'Player 002')];
        const replay = [{ ...reference[0], id: 99 }];

        expect(classes(diffTable('gamelog_join_leave', reference, replay, facts()))).toEqual(['equal']);
    });

    it('names the columns that differ under the same key', () => {
        const reference = [location('2026-02-14T19:58:24.000Z', WORLD, 2509000)];
        const replay = [{ ...reference[0], time: 2505000, group_name: 'Group 001' }];

        const [difference] = diffTable('gamelog_location', reference, replay, facts());

        expect(difference.class).toBe('fieldDiff');
        expect(difference.columns).toEqual(['group_name', 'time']);
    });

    it('calls a row only the desktop wrote missing, and one only the replay wrote extra', () => {
        const reference = [joinLeave('2026-02-14T20:10:00.000Z', 'OnPlayerJoined', 'Player 003')];
        const replay = [joinLeave('2026-02-14T20:15:33.000Z', 'OnPlayerLeft', 'Player 002')];

        expect(classes(diffTable('gamelog_join_leave', reference, replay, facts()))).toEqual(['extra', 'missing']);
    });

    it('explains a "left" row written when the replay closed a session the desktop never closed', () => {
        const replay = [joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006', 842000)];

        expect(classes(diffTable('gamelog_join_leave', [], replay, facts()))).toEqual(['extraLeftAtClose']);
    });

    it('pairs the desktop\'s "left" row at the exit it noticed with the replay\'s at the closing line', () => {
        const reference = [joinLeave('2026-02-14T21:44:21.000Z', 'OnPlayerLeft', 'Player 006', 846000)];
        const replay = [joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006', 842000)];

        const differences = diffTable('gamelog_join_leave', reference, replay, facts());

        expect(classes(differences)).toEqual(['leftAtCloseMoved']);
        expect(differences[0].reference).toBe(reference[0]);
        expect(differences[0].replay).toBe(replay[0]);
    });

    it('does not pair "left" rows that differ in more than the close time', () => {
        const replay = [joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006', 842000)];
        const wrongUser = [
            { ...joinLeave('2026-02-14T21:44:21.000Z', 'OnPlayerLeft', 'Player 006', 846000), user_id: 'usr_x' }
        ];
        // Noticed 4 s later, but the stay is 10 s longer.
        const wrongDuration = [joinLeave('2026-02-14T21:44:21.000Z', 'OnPlayerLeft', 'Player 006', 852000)];

        for (const reference of [wrongUser, wrongDuration]) {
            expect(classes(diffTable('gamelog_join_leave', reference, replay, facts()))).toEqual(['extra', 'missing']);
        }
    });

    it('does not pair a "left" row too far from the close, or for another player', () => {
        const reference = [
            joinLeave('2026-02-14T22:00:00.000Z', 'OnPlayerLeft', 'Player 006'),
            joinLeave('2026-02-14T21:44:18.000Z', 'OnPlayerLeft', 'Player 007')
        ];
        const replay = [joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006')];

        // The desktop closed the session too (its row for Player 007), so the replay's row is not explained.
        expect(classes(diffTable('gamelog_join_leave', reference, replay, facts()))).toEqual([
            'extra',
            'missing',
            'missing'
        ]);
    });

    it('does not pair a desktop "left" row from before the close: the server dropped a player-left line', () => {
        const reference = [
            joinLeave('2026-02-14T21:42:17.000Z', 'OnPlayerLeft', 'Player 005', 700000),
            joinLeave('2026-02-14T21:44:21.000Z', 'OnPlayerLeft', 'Player 006', 846000)
        ];
        // The server ignored Player 005's line, so it still had them at the close.
        const replay = [
            joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 005', 820000),
            joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006', 842000)
        ];

        const differences = diffTable('gamelog_join_leave', reference, replay, facts());

        expect(classes(differences)).toEqual(['extra', 'leftAtCloseMoved', 'missing']);
        expect(differences.find((difference) => difference.class === 'extra').replay.display_name).toBe('Player 005');
    });

    it('calls a close row for someone who already left extra when the desktop closed the session too', () => {
        const reference = [
            joinLeave('2026-02-14T21:30:00.000Z', 'OnPlayerLeft', 'Player 005', 600000),
            joinLeave('2026-02-14T21:44:21.000Z', 'OnPlayerLeft', 'Player 006', 846000)
        ];
        const replay = [
            reference[0],
            joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 005', 1420000),
            joinLeave('2026-02-14T21:44:17.000Z', 'OnPlayerLeft', 'Player 006', 842000)
        ];

        expect(classes(diffTable('gamelog_join_leave', reference, replay, facts()))).toEqual([
            'equal',
            'extra',
            'leftAtCloseMoved'
        ]);
    });

    it('tells a session-end location time apart from any other time difference', () => {
        const closed = location('2026-02-14T21:30:09.000Z', WORLD, 848000);
        const midSession = location('2026-02-14T19:58:24.000Z', WORLD, 2509000);
        const replay = [
            { ...closed, time: 844000 },
            { ...midSession, time: 2400000 }
        ];

        expect(classes(diffTable('gamelog_location', [closed, midSession], replay, facts()))).toEqual([
            'fieldDiff',
            'locationTimeAtClose'
        ]);
    });

    it("calls a location row with no log line behind it the API path's, and one with a line missing", () => {
        const reference = [
            location('2026-02-19T20:00:00.000Z', QUEST_WORLD),
            location('2026-02-14T19:58:24.000Z', WORLD)
        ];

        expect(classes(diffTable('gamelog_location', reference, [], facts()))).toEqual(['apiLocation', 'missing']);
    });

    it('summarises counts per table and class, and the columns behind each field difference', () => {
        const reference = [location('2026-02-14T19:58:24.000Z', WORLD, 1000)];
        const differences = diffTable('gamelog_location', reference, [{ ...reference[0], time: 2000 }], facts());

        const summary = summarise(differences);
        const markdown = summaryMarkdown(summary, differences);

        expect(summary.gamelog_location.fieldDiff).toBe(1);
        expect(summary.gamelog_event.equal).toBe(0);
        expect(markdown).toContain('| gamelog_location | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |');
        expect(markdown).toContain('- gamelog_location: time: 1');
        expect(markdown).not.toContain(WORLD);
    });
});

describe('game-log replay database copy', () => {
    it('removes a write-ahead log an earlier run left at the destination', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'gamelog-replay-copy-'));
        try {
            const from = path.join(dir, 'source.sqlite3');
            const to = path.join(dir, 'replay.sqlite3');
            writeFileSync(from, 'fresh');
            writeFileSync(`${to}-wal`, 'stale');
            writeFileSync(`${to}-shm`, 'stale');

            copyDatabase(from, to);

            expect(readFileSync(to, 'utf8')).toBe('fresh');
            expect(existsSync(`${to}-wal`)).toBe(false);
            expect(existsSync(`${to}-shm`)).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('copies the source write-ahead log over a stale one', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'gamelog-replay-copy-'));
        try {
            const from = path.join(dir, 'source.sqlite3');
            const to = path.join(dir, 'replay.sqlite3');
            writeFileSync(from, 'fresh');
            writeFileSync(`${from}-wal`, 'fresh log');
            writeFileSync(`${to}-wal`, 'stale');

            copyDatabase(from, to);

            expect(readFileSync(`${to}-wal`, 'utf8')).toBe('fresh log');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses to copy a database onto itself, keeping its write-ahead log', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'gamelog-replay-copy-'));
        try {
            const file = path.join(dir, 'VRCX.sqlite3');
            writeFileSync(file, 'db');
            writeFileSync(`${file}-wal`, 'log');

            expect(() => copyDatabase(file, path.join(dir, '.', 'VRCX.sqlite3'))).toThrow(/onto itself/);
            expect(readFileSync(`${file}-wal`, 'utf8')).toBe('log');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
