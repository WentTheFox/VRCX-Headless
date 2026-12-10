/**
 * `shared/link/row-router.ts`: pushed rows reach the Feed and Game Log once,
 * whichever order they and a table lookup's reply (or this client's own
 * write) arrive in; bursts and an overgrown key set reload the table; the
 * Bio alert comes from the row unless this client raised it; `changed`
 * re-reads after a pause, except when this client caused it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRowRouter, ROW_ROUTER_LIMITS } from '../../../shared/link/row-router.ts';

function setup() {
    const actions = {
        addFeedEntry: vi.fn(),
        addGameLog: vi.fn(),
        queueFeedNoty: vi.fn(),
        addSharedFeedEntry: vi.fn(),
        initFriendLogHistoryTable: vi.fn(),
        reloadTable: vi.fn()
    };
    const log = { error: vi.fn(), warn: vi.fn() };
    const router = createRowRouter({ actions, clientId: () => 'client-me', now: () => Date.now(), log });
    return { actions, log, router };
}

const gps = (rowId: number, extra: Record<string, unknown> = {}) => ({
    rowId,
    type: 'GPS',
    userId: 'usr_a',
    location: `wrld_x:${rowId}`,
    ...extra
});

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('row router', () => {
    it('shows a pushed row through its table action', () => {
        const { actions, router } = setup();
        router.applyRow({ set: 'feed.gps', rows: [gps(1)] });
        router.applyRow({ set: 'gamelog.location', rows: [{ rowId: 1, type: 'Location' }] });
        expect(actions.addFeedEntry).toHaveBeenCalledWith(gps(1));
        expect(actions.addGameLog).toHaveBeenCalledWith({ rowId: 1, type: 'Location' });
    });

    it('skips a row already applied, keyed by table and rowId', () => {
        const { actions, router } = setup();
        router.applyRow({ set: 'feed.gps', rows: [gps(1)] });
        router.applyRow({ set: 'feed.gps', rows: [gps(1)] });
        router.applyRow({ set: 'feed.status', rows: [{ rowId: 1, type: 'Status', userId: 'usr_a' }] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(2);
    });

    it('lookup then push: holds the push until a task after the reply, and applies it once', async () => {
        const { actions, router } = setup();
        router.lookupStarted('feed');
        router.applyRow({ set: 'feed.gps', rows: [gps(5)] });
        expect(actions.addFeedEntry).not.toHaveBeenCalled();
        // The reply was computed before the row was committed.
        router.lookupSettled('feed', [gps(4)]);
        expect(actions.addFeedEntry).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(1);
        expect(actions.addFeedEntry).toHaveBeenCalledWith(gps(5));
    });

    it('lookup then push: skips the held row when the reply already carries it', async () => {
        const { actions, router } = setup();
        router.lookupStarted('feed');
        router.applyRow({ set: 'feed.gps', rows: [gps(5)] });
        router.lookupSettled('feed', [gps(5)]);
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.addFeedEntry).not.toHaveBeenCalled();
    });

    it('push then lookup: the row is shown once, and not again from the lookup', async () => {
        const { actions, router } = setup();
        router.applyRow({ set: 'feed.gps', rows: [gps(6)] });
        router.lookupStarted('feed');
        router.lookupSettled('feed', [gps(6)]);
        await vi.advanceTimersByTimeAsync(0);
        router.applyRow({ set: 'feed.gps', rows: [gps(6)] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(1);
    });

    it('a feed lookup holds every feed table but not the game log, and a failed one releases them', async () => {
        const { actions, router } = setup();
        router.lookupStarted('feed');
        router.applyRow({ set: 'feed.onlineOffline', rows: [{ rowId: 1, type: 'Online', userId: 'usr_a' }] });
        router.applyRow({ set: 'gamelog.event', rows: [{ rowId: 1, type: 'Event' }] });
        expect(actions.addFeedEntry).not.toHaveBeenCalled();
        expect(actions.addGameLog).toHaveBeenCalledTimes(1);
        router.lookupSettled('feed', null);
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(1);
    });

    it('own-write race: holds the push of the row the client is writing, then skips it', async () => {
        const { actions, router } = setup();
        router.ownWriteStarted('gamelog.location');
        router.applyRow({ set: 'gamelog.location', rows: [{ rowId: 9, type: 'Location' }] });
        router.ownWriteSettled('gamelog.location', { rowId: 9, type: 'Location' });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.addGameLog).not.toHaveBeenCalled();
        // The bulk writer returns an array.
        router.ownWriteStarted('gamelog.joinLeave');
        router.applyRow({ set: 'gamelog.joinLeave', rows: [{ rowId: 1 }, { rowId: 2 }, { rowId: 3 }] });
        router.ownWriteSettled('gamelog.joinLeave', [{ rowId: 1 }, { rowId: 2 }]);
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.addGameLog).toHaveBeenCalledTimes(1);
        expect(actions.addGameLog).toHaveBeenCalledWith({ rowId: 3 });
    });

    it('a burst of more than 200 rows for one table within a second is dropped, and the table reloaded once', async () => {
        const { actions, router } = setup();
        for (let id = 1; id <= ROW_ROUTER_LIMITS.burstRows + 50; id++) {
            router.applyRow({ set: 'feed.gps', rows: [gps(id)] });
        }
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(ROW_ROUTER_LIMITS.burstRows);
        router.applyRow({ set: 'feed.status', rows: [{ rowId: 1, type: 'Status', userId: 'usr_a' }] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(ROW_ROUTER_LIMITS.burstRows + 1);
        expect(actions.reloadTable).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.burstWindowMs);
        expect(actions.reloadTable).toHaveBeenCalledTimes(1);
        expect(actions.reloadTable).toHaveBeenCalledWith('feed');
        // Quiet again: rows apply as before.
        router.applyRow({ set: 'feed.gps', rows: [gps(10_000)] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(ROW_ROUTER_LIMITS.burstRows + 2);
    });

    it('rows spread over seconds are not a burst', async () => {
        const { actions, router } = setup();
        for (let id = 1; id <= 300; id++) {
            router.applyRow({ set: 'feed.gps', rows: [gps(id)] });
            await vi.advanceTimersByTimeAsync(10);
        }
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(300);
        expect(actions.reloadTable).not.toHaveBeenCalled();
    });

    it('reloads a table once its applied keys pass the limit, and starts again', async () => {
        const { actions, router } = setup();
        for (let id = 1; id <= ROW_ROUTER_LIMITS.appliedMax + 1; id++) {
            router.applyRow({ set: 'gamelog.videoPlay', rows: [{ rowId: id }] });
            if (id % 150 === 0) {
                await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.burstWindowMs);
            }
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.reloadTable).toHaveBeenCalledTimes(1);
        expect(actions.reloadTable).toHaveBeenCalledWith('gamelog');
        expect(router.debugState().tables.gamelog_video_play.applied).toBe(0);
    });

    it('raises the Bio alert from the row, once', () => {
        const { actions, router } = setup();
        const bio = { rowId: 3, type: 'Bio', userId: 'usr_b', bio: 'new' };
        router.applyRow({ set: 'feed.bio', rows: [bio] });
        router.applyRow({ set: 'feed.bio', rows: [bio] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(1);
        expect(actions.queueFeedNoty).toHaveBeenCalledTimes(1);
        expect(actions.queueFeedNoty).toHaveBeenCalledWith(bio);
        expect(actions.addSharedFeedEntry).toHaveBeenCalledWith(bio);
    });

    it('does not raise the Bio alert when this client derived the same change, but still shows the row', async () => {
        const { actions, router } = setup();
        router.noteDropped('feed.bio', { userId: 'usr_b', bio: 'new' });
        router.applyRow({ set: 'feed.bio', rows: [{ rowId: 3, type: 'Bio', userId: 'usr_b', bio: 'new' }] });
        expect(actions.addFeedEntry).toHaveBeenCalledTimes(1);
        expect(actions.queueFeedNoty).not.toHaveBeenCalled();
        // Another bio, or the same one after the record has expired, alerts.
        router.applyRow({ set: 'feed.bio', rows: [{ rowId: 4, type: 'Bio', userId: 'usr_b', bio: 'other' }] });
        expect(actions.queueFeedNoty).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.droppedMs + 1);
        router.applyRow({ set: 'feed.bio', rows: [{ rowId: 5, type: 'Bio', userId: 'usr_b', bio: 'new' }] });
        expect(actions.queueFeedNoty).toHaveBeenCalledTimes(2);
    });

    it('re-reads a changed set after 2 seconds, once for several messages', async () => {
        const { actions, router } = setup();
        router.applyChanged({ set: 'friendLog', by: null });
        router.applyChanged({ set: 'friendLog', by: 'client-other' });
        router.applyChanged({ set: 'gamelog', by: null });
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.changedDelayMs - 1);
        expect(actions.initFriendLogHistoryTable).not.toHaveBeenCalled();
        expect(actions.reloadTable).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(actions.initFriendLogHistoryTable).toHaveBeenCalledTimes(1);
        expect(actions.reloadTable).toHaveBeenCalledWith('gamelog');
    });

    it('ignores a changed set this client caused, and sets it has no loader for', async () => {
        const { actions, router } = setup();
        router.applyChanged({ set: 'friendLog', by: 'client-me' });
        router.applyChanged({ set: 'tempAutoAccept', by: null });
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.changedDelayMs * 2);
        expect(actions.initFriendLogHistoryTable).not.toHaveBeenCalled();
        expect(actions.reloadTable).not.toHaveBeenCalled();
    });

    it('counts pushed feed rows with no local entry, and logs the count once a minute', async () => {
        const { log, router } = setup();
        router.noteDropped('feed.gps', { userId: 'usr_a' });
        router.applyRow({ set: 'feed.gps', rows: [gps(1)] });
        router.applyRow({ set: 'feed.gps', rows: [gps(2, { userId: 'usr_z' })] });
        router.applyRow({ set: 'gamelog.event', rows: [{ rowId: 1 }] });
        expect(router.debugState().unmatchedPushedRows).toBe(1);
        expect(log.warn).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.unmatchedLogMs);
        expect(log.warn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(ROW_ROUTER_LIMITS.unmatchedLogMs);
        expect(log.warn).toHaveBeenCalledTimes(1);
    });

    it('logs an action that fails instead of throwing', async () => {
        const { actions, log, router } = setup();
        actions.addFeedEntry.mockImplementation(() => {
            throw new Error('boom');
        });
        actions.addGameLog.mockRejectedValue(new Error('later'));
        expect(() => router.applyRow({ set: 'feed.gps', rows: [gps(1)] })).not.toThrow();
        router.applyRow({ set: 'gamelog.event', rows: [{ rowId: 1 }] });
        await vi.advanceTimersByTimeAsync(0);
        expect(log.error).toHaveBeenCalledTimes(2);
    });
});
