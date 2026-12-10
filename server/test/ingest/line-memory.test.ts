/**
 * What a device line's retry needs of upstream's memory, on upstream's real
 * game-log and notification stores. A line whose write failed is run again,
 * and upstream skips a video, resource or notification it already holds in
 * memory: without that memory put back as it was before the attempt, the
 * retry would store nothing.
 */
import { describe, expect, it } from 'vitest';

import { mountHeadlessApp } from '../../src/app.ts';
import { saveLineMemory } from '../../src/ingest/line-memory.ts';

// The server's own app: the stores as `serve` builds them.
const { stores } = await mountHeadlessApp();

describe("a device line's memory", () => {
    // Passing proves each value upstream reads to skip a repeat is put back on the real stores, through their own
    // setters and refs, and that what the attempt added is gone.
    it('puts back what an attempt changed in the real stores', () => {
        const { gameLog, notification: notifications } = stores;
        gameLog.setLastVideoUrl('https://example.invalid/before');
        notifications.notificationTable.data.push({ id: 'not_before' });
        const restore = saveLineMemory(gameLog, notifications);

        // What upstream's handlers change for a video, a resource load and a recovered notification.
        gameLog.setLastVideoUrl('https://example.invalid/attempt');
        gameLog.setLastResourceloadUrl('https://example.invalid/image.png');
        gameLog.nowPlaying = { ...gameLog.nowPlaying, url: 'https://example.invalid/attempt', playing: true };
        notifications.notificationTable.data.push({ id: 'not_attempt' });
        notifications.unseenNotifications.push('not_attempt');
        restore();

        expect(gameLog.lastVideoUrl).toBe('https://example.invalid/before');
        expect(gameLog.lastResourceloadUrl).toBe('');
        expect(gameLog.nowPlaying.url).toBe('');
        expect(gameLog.nowPlaying.playing).toBe(false);
        expect(notifications.notificationTable.data.map((row: { id: string }) => row.id)).toEqual(['not_before']);
        expect(notifications.unseenNotifications).toEqual([]);
    });
});
