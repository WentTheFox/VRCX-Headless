import { describe, expect, test } from 'vitest';

import {
    buildHeatmapBuckets,
    buildOverlapBuckets,
    buildSessionsFromEvents,
    buildSessionsFromGamelog
} from '../activityEngine.js';

const HOUR = 60 * 60 * 1000;
const sum = (buckets) => buckets.reduce((total, minutes) => total + minutes, 0);
const spans = (sessions) => sessions.map(({ start, end }) => ({ start, end }));

describe('activity sessions longer than 8 hours', () => {
    const start = new Date(2026, 11, 1, 8, 0, 0).getTime();
    const windowStart = start - 24 * HOUR;
    const now = start + 48 * HOUR;

    test('the heatmap counts the whole session', () => {
        const buckets = buildHeatmapBuckets([{ start, end: start + 12 * HOUR }], windowStart, now);
        expect(sum(buckets)).toBe(12 * 60);
    });

    test('the overlap counts the whole shared time', () => {
        const self = [{ start, end: start + 12 * HOUR }];
        const friend = [{ start: start + 2 * HOUR, end: start + 14 * HOUR }];
        expect(sum(buildOverlapBuckets(self, friend, windowStart, now))).toBe(10 * 60);
    });

    test('a session is still cut at now', () => {
        const buckets = buildHeatmapBuckets([{ start, end: start + 12 * HOUR }], windowStart, start + 10 * HOUR);
        expect(sum(buckets)).toBe(10 * 60);
    });
});

describe('sessions whose end was not observed', () => {
    const start = new Date(2026, 11, 1, 8, 0, 0).getTime();
    const at = (ms) => new Date(ms).toISOString();

    test('an Offline that was seen ends a long session where it happened', () => {
        const { sessions } = buildSessionsFromEvents([
            { type: 'Online', created_at: at(start) },
            { type: 'Offline', created_at: at(start + 20 * HOUR) }
        ]);
        expect(sessions).toEqual([{ start, end: start + 20 * HOUR }]);
    });

    test('an Online with no Offline before the next Online is capped at 8 hours', () => {
        // The Offline was missed: three days of downtime must not count as online.
        const { sessions } = buildSessionsFromEvents([
            { type: 'Online', created_at: at(start) },
            { type: 'Online', created_at: at(start + 72 * HOUR) }
        ]);
        expect(sessions).toEqual([{ start, end: start + 8 * HOUR }]);
    });

    test('a game-log row with its time counts whole', () => {
        const rows = [{ created_at: at(start), time: 12 * HOUR }];
        expect(spans(buildSessionsFromGamelog(rows, undefined, start + 48 * HOUR))).toEqual([
            { start, end: start + 12 * HOUR }
        ]);
    });

    test('a game-log row left at time 0 is capped at 8 hours', () => {
        // A crash: the next join came 30 hours later.
        const rows = [
            { created_at: at(start), time: 0 },
            { created_at: at(start + 30 * HOUR), time: HOUR }
        ];
        expect(spans(buildSessionsFromGamelog(rows, undefined, start + 48 * HOUR))).toEqual([
            { start, end: start + 8 * HOUR },
            { start: start + 30 * HOUR, end: start + 31 * HOUR }
        ]);
    });
});
