/**
 * What a device line's retry needs of upstream's memory, on upstream's real
 * game-log and notification stores. A line whose write failed is run again,
 * and upstream skips a video, resource or notification it already holds in
 * memory: without that memory put back as it was before the attempt, the
 * retry would store nothing. What changed meanwhile from elsewhere (the
 * pipeline, a client) must survive the rollback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { database } from '../../../vrcx-patched/src/services/database/index.js';
import { watchState } from '../../../vrcx-patched/src/services/watchState.js';
import { mountHeadlessApp } from '../../src/app.ts';
import { createLineMemory } from '../../src/ingest/line-memory.ts';

// Signed in from the start, as the notification source requires. Signing in later would run upstream's sign-in
// watchers, one of which empties the notification table, and its sign-in flow, which signs out again offline.
vi.mock('../../../vrcx-patched/src/services/watchState.js', async (importOriginal) => {
    const actual: any = await importOriginal();
    actual.watchState.isLoggedIn = true;
    return actual;
});

// The server's own app: the stores as `serve` builds them.
const { stores } = await mountHeadlessApp();

/** An invite as the game writes it to its log, received `ageMs` ago. */
function inviteLine(id: string, ageMs: number) {
    const at = new Date(Date.now() - ageMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    const created = `${pad(at.getUTCMonth() + 1)}/${pad(at.getUTCDate())}/${at.getUTCFullYear()} ${at.toISOString().slice(11, 19)}`;
    return {
        dt: at.toISOString(),
        json:
            `Notification from username:Friend, sender user id:usr_00000000-0000-0000-0000-00000000000f to ` +
            `usr_00000000-0000-0000-0000-000000000001 of type: invite, id: ${id}, created at: ${created} UTC, ` +
            `details: {{worldId=wrld_00000000-0000-0000-0000-000000000001:1, worldName=A World}}, type:invite, ` +
            `m seen:False, message: ""`
    };
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

beforeEach(() => {
    stores.user.currentUser.id = 'usr_00000000-0000-0000-0000-000000000001';
    vi.spyOn(database, 'recordNotificationDelivery').mockResolvedValue(undefined);
    vi.spyOn(database, 'hasNotification').mockResolvedValue(false);
    vi.spyOn(database, 'addNotificationToDatabase').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stores.notification.notificationTable.data.splice(0);
    stores.notification.unseenNotifications.splice(0);
    stores.gameLog.setLastVideoUrl('');
    stores.gameLog.setLastResourceloadUrl('');
    stores.gameLog.nowPlaying = { ...stores.gameLog.nowPlaying, url: '', playing: false };
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("a device line's memory", () => {
    // Passing proves each value upstream reads to skip a repeat is put back on the real stores, through their own
    // setters and refs, and that the notification the attempt recovered, through upstream's own handler, is gone.
    it('puts back what an attempt changed in the real stores', async () => {
        const { gameLog, notification: notifications } = stores;
        gameLog.setLastVideoUrl('https://example.invalid/before');
        notifications.notificationTable.data.push({ id: 'not_before' });
        const memory = createLineMemory(gameLog, notifications);
        const restore = memory.save();

        // What upstream's handlers change for a video, a resource load and a recovered notification.
        gameLog.setLastVideoUrl('https://example.invalid/attempt');
        gameLog.setLastResourceloadUrl('https://example.invalid/image.png');
        gameLog.nowPlaying = { ...gameLog.nowPlaying, url: 'https://example.invalid/attempt', playing: true };
        await memory.handleGameLogNotification(inviteLine('not_attempt', 10 * 60_000));
        expect(watchState.isLoggedIn).toBe(true);
        expect(ids(notifications.notificationTable.data)).toEqual(['not_before', 'not_attempt']);
        restore();

        expect(gameLog.lastVideoUrl).toBe('https://example.invalid/before');
        expect(gameLog.lastResourceloadUrl).toBe('');
        expect(gameLog.nowPlaying.url).toBe('');
        expect(gameLog.nowPlaying.playing).toBe(false);
        expect(ids(notifications.notificationTable.data)).toEqual(['not_before']);
        expect(notifications.unseenNotifications).toEqual([]);

        // The retry recovers it again: nothing in memory says it is known.
        const retry = memory.save();
        await memory.handleGameLogNotification(inviteLine('not_attempt', 10 * 60_000));
        expect(ids(notifications.notificationTable.data)).toEqual(['not_before', 'not_attempt']);
        void retry;
    });

    // Live lines do not hold the pipeline's frames, and clients mark notifications seen while a line awaits its
    // writes. Passing proves a failed attempt's rollback takes back only the notification the attempt added: one the
    // pipeline delivered meanwhile stays, and one marked seen meanwhile stays seen.
    it('keeps the notification changes made elsewhere while the attempt ran', async () => {
        const { gameLog, notification: notifications } = stores;
        notifications.notificationTable.data.push({ id: 'not_waiting' });
        notifications.unseenNotifications.push('not_waiting');
        const memory = createLineMemory(gameLog, notifications);
        const restore = memory.save();

        // The attempt recovers a notification from the game log, by upstream's live path.
        await memory.handleGameLogNotification(inviteLine('not_attempt', 30_000));
        expect(ids(notifications.notificationTable.data)).toEqual(['not_waiting', 'not_attempt']);
        // Meanwhile the pipeline delivers one, and a client marks the waiting one seen.
        notifications.notificationTable.data.push({ id: 'not_pipeline' });
        notifications.unseenNotifications.push('not_pipeline');
        notifications.unseenNotifications.splice(notifications.unseenNotifications.indexOf('not_waiting'), 1);
        restore();

        expect(ids(notifications.notificationTable.data)).toEqual(['not_waiting', 'not_pipeline']);
        expect(notifications.unseenNotifications).toEqual(['not_pipeline']);
    });

    /** A "Now Playing" spec event from a video player, as upstream's game-log handler takes it. */
    const nowPlayingEvent = (event: Record<string, unknown>) => ({
        dt: new Date().toISOString(),
        data: JSON.stringify({ id: 'player-1', ...event })
    });
    const LOCATION = 'wrld_00000000-0000-0000-0000-000000000001:1';

    /** Runs one attempt of a line on the real game-log store, and puts the memory back when its write failed. */
    async function attempt(memory: ReturnType<typeof createLineMemory>, run: () => Promise<unknown>, fails: boolean) {
        const restore = memory.save();
        try {
            await run();
        } catch {
            // The flow throws on the failed write; the line is retried from the state before it.
        }
        if (fails) {
            restore();
        }
    }

    // Upstream fills in the title of the video playing after it was stored without one, and marks it filled in its
    // private memory before the write. Passing proves a title whose write failed is written again by the retry.
    it('writes a video title again when its first write failed', async () => {
        const { gameLog, notification: notifications } = stores;
        gameLog.clearNowPlaying();
        gameLog.resetNowPlayingProducers();
        vi.spyOn(database, 'addGamelogVideoPlayToDatabase').mockImplementation(async (entry: any) => ({
            ...entry,
            rowId: 7
        }));
        const titleWrite = vi.spyOn(database, 'updateGamelogVideoPlayName').mockResolvedValue(undefined);
        const memory = createLineMemory(gameLog, notifications);
        await attempt(
            memory,
            () =>
                gameLog.handleNowPlayingEvent(
                    nowPlayingEvent({ type: 'mediaChange', mediaUrl: 'https://example.invalid/video.mp4' }),
                    LOCATION
                ),
            false
        );

        const title = () =>
            gameLog.handleNowPlayingEvent(nowPlayingEvent({ type: 'mediaInfo', mediaName: 'A Song' }), LOCATION);
        titleWrite.mockRejectedValueOnce(new Error('disk I/O error'));
        await attempt(memory, title, true);
        await attempt(memory, title, false);
        expect(titleWrite.mock.calls).toEqual([
            [7, 'A Song'],
            [7, 'A Song']
        ]);
    });

    // A player whose URL is hidden publishes nothing until it names its video; upstream records the video as
    // published before storing it. Passing proves a play whose first write failed is stored by the retry.
    it('stores a named video again when its first write failed', async () => {
        const { gameLog, notification: notifications } = stores;
        gameLog.clearNowPlaying();
        gameLog.resetNowPlayingProducers();
        const playWrite = vi
            .spyOn(database, 'addGamelogVideoPlayToDatabase')
            .mockImplementation(async (entry: any) => ({ ...entry, rowId: 8 }));
        const memory = createLineMemory(gameLog, notifications);
        await attempt(
            memory,
            () =>
                gameLog.handleNowPlayingEvent(
                    nowPlayingEvent({
                        type: 'mediaChange',
                        mediaUrl: 'https://example.invalid/hidden.mp4',
                        hideUrl: true
                    }),
                    LOCATION
                ),
            false
        );
        expect(playWrite).not.toHaveBeenCalled();

        const named = () =>
            gameLog.handleNowPlayingEvent(nowPlayingEvent({ type: 'mediaInfo', mediaName: 'Hidden Song' }), LOCATION);
        playWrite.mockRejectedValueOnce(new Error('disk I/O error'));
        await attempt(memory, named, true);
        await attempt(memory, named, false);
        expect(playWrite).toHaveBeenCalledTimes(2);
        expect(playWrite.mock.calls[1][0]).toMatchObject({ videoName: 'Hidden Song' });
    });

    // A stopped player that plays again is followed afresh, and upstream records it as followed before storing the
    // play. Passing proves a play whose first write failed is stored by the retry, which needs the player it follows
    // put back.
    it('stores a restarted video again when its first write failed', async () => {
        const { gameLog, notification: notifications } = stores;
        gameLog.clearNowPlaying();
        gameLog.resetNowPlayingProducers();
        const playWrite = vi
            .spyOn(database, 'addGamelogVideoPlayToDatabase')
            .mockImplementation(async (entry: any) => ({ ...entry, rowId: 9 }));
        const memory = createLineMemory(gameLog, notifications);
        for (const event of [
            { type: 'mediaChange', mediaUrl: 'https://example.invalid/restarted.mp4' },
            { type: 'mediaStop' }
        ]) {
            await attempt(memory, () => gameLog.handleNowPlayingEvent(nowPlayingEvent(event), LOCATION), false);
        }
        expect(playWrite).toHaveBeenCalledTimes(1);

        const play = () =>
            gameLog.handleNowPlayingEvent(nowPlayingEvent({ type: 'mediaPlay', mediaTime: 0 }), LOCATION);
        playWrite.mockRejectedValueOnce(new Error('disk I/O error'));
        await attempt(memory, play, true);
        await attempt(memory, play, false);
        expect(playWrite).toHaveBeenCalledTimes(3);
    });
});
