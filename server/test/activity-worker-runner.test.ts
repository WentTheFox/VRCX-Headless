/**
 * `server/src/shims/activity-worker-runner.ts`: the in-process stand-in for
 * upstream's activity worker.
 */
import { describe, expect, it } from 'vitest';

import { runActivityWorkerTask } from '../src/shims/activity-worker-runner.ts';

describe('computeSessionsSnapshot', () => {
    it('marks only the last game-log session as an open tail, and stamps the revision', async () => {
        const start = Date.UTC(2026, 0, 1);
        const rows = [
            { created_at: new Date(start).toISOString(), time: 60_000 },
            { created_at: new Date(start + 86_400_000).toISOString(), time: 60_000 }
        ];
        const result = await runActivityWorkerTask('computeSessionsSnapshot', {
            sourceType: 'self_gamelog',
            sourceRevision: 'r1',
            rows,
            mergeGapMs: 1000,
            nowMs: start + 2 * 86_400_000,
            mayHaveOpenTail: true
        });
        expect(result.pendingSessionStartAt).toBeNull();
        expect(result.sessions.length).toBeGreaterThan(0);
        expect(result.sessions.map((session) => session.isOpenTail)).toEqual(
            result.sessions.map((_session, index) => index === result.sessions.length - 1)
        );
        expect(result.sessions.every((session) => session.sourceRevision === 'r1')).toBe(true);
    });

    it('never marks an event-built session as an open tail', async () => {
        const result = await runActivityWorkerTask('computeSessionsSnapshot', {
            sourceType: 'friend_events',
            sourceRevision: 'r2',
            events: [
                { type: 'Online', created_at: '2026-01-01T10:00:00.000Z' },
                { type: 'Offline', created_at: '2026-01-01T11:00:00.000Z' }
            ],
            initialStart: null
        });
        expect(result.sessions).toHaveLength(1);
        expect(result.sessions.every((session) => session.isOpenTail === false)).toBe(true);
        expect(result.sessions.every((session) => session.sourceRevision === 'r2')).toBe(true);
    });
});
