import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref, toRaw } from 'vue';

const mocks = vi.hoisted(() => ({
    database: {
        recordNotificationDelivery: vi.fn(() => Promise.resolve()),
        hasNotification: vi.fn(() => Promise.resolve(false)),
        addNotificationToDatabase: vi.fn()
    },
    watchState: { isLoggedIn: true },
    parseLogNotification: vi.fn()
}));

vi.mock('../../../services/database', () => ({ database: mocks.database }));
vi.mock('../../../services/watchState', () => ({ watchState: mocks.watchState }));
vi.mock('../../../shared/utils/gameLogNotification', () => ({
    parseLogNotification: mocks.parseLogNotification
}));

const { useGameLogNotifications } = await import('../gameLogNotifications.js');
const { setResyncing } = await import('../../../shared/utils/resyncState.js');

const MINUTE = 60 * 1000;

function setup() {
    const store = {
        userStore: { currentUser: { id: 'usr_me' } },
        uiStore: { notifyMenu: vi.fn() },
        notificationTable: ref({ data: [] }),
        unseenNotifications: ref([]),
        applyNotification: vi.fn((json) => ({ ...json, applied: true })),
        handleNotification: vi.fn()
    };
    return { store, ...useGameLogNotifications(store) };
}

function logEntry(json, ageMs = 0) {
    mocks.parseLogNotification.mockReturnValue(json);
    return { dt: new Date(Date.now() - ageMs).toISOString(), json: 'raw log text' };
}

const invite = {
    id: 'not_1',
    type: 'invite',
    senderUserId: 'usr_friend',
    senderUsername: 'Friend',
    created_at: '2026-12-09T00:00:00.000Z'
};

describe('useGameLogNotifications', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.watchState.isLoggedIn = true;
        mocks.database.hasNotification.mockResolvedValue(false);
    });

    afterEach(() => {
        delete globalThis.LogWatcher;
    });

    describe('handleGameLogNotification', () => {
        it('does nothing before login; the backfill picks those up', async () => {
            mocks.watchState.isLoggedIn = false;
            const { handleGameLogNotification } = setup();
            await handleGameLogNotification(logEntry(invite));
            expect(mocks.parseLogNotification).not.toHaveBeenCalled();
            expect(mocks.database.recordNotificationDelivery).not.toHaveBeenCalled();
        });

        it('ignores a log line that does not parse', async () => {
            const { handleGameLogNotification } = setup();
            await handleGameLogNotification(logEntry(null));
            expect(mocks.database.recordNotificationDelivery).not.toHaveBeenCalled();
        });

        it('records when the game received it, for every type', async () => {
            const { handleGameLogNotification } = setup();
            const entry = logEntry({ ...invite, type: 'friendRequest' });
            await handleGameLogNotification(entry);
            expect(mocks.database.recordNotificationDelivery).toHaveBeenCalledWith({
                id: 'not_1',
                type: 'friendRequest',
                senderUsername: 'Friend',
                createdAt: invite.created_at,
                source: 'log',
                at: entry.dt
            });
            // Not in the invite family: recorded, not recovered.
            expect(mocks.database.hasNotification).not.toHaveBeenCalled();
        });

        it.each([
            ['sent by the current user', { ...invite, senderUserId: 'usr_me' }, () => {}],
            [
                'already in the table',
                invite,
                (store) => {
                    store.notificationTable.value.data.push({ id: 'not_1' });
                }
            ],
            [
                'already in the database',
                invite,
                () => {
                    mocks.database.hasNotification.mockResolvedValue(true);
                }
            ]
        ])('does not recover a notification %s', async (_name, json, arrange) => {
            const { store, handleGameLogNotification } = setup();
            arrange(store);
            await handleGameLogNotification(logEntry(json));
            expect(store.handleNotification).not.toHaveBeenCalled();
            expect(store.applyNotification).not.toHaveBeenCalled();
        });

        it('does not recover one the pipeline delivered while the database was checked', async () => {
            const { store, handleGameLogNotification } = setup();
            mocks.database.hasNotification.mockImplementation(async () => {
                store.notificationTable.value.data.push({ id: 'not_1' });
                return false;
            });
            await handleGameLogNotification(logEntry(invite));
            expect(store.handleNotification).not.toHaveBeenCalled();
            expect(store.applyNotification).not.toHaveBeenCalled();
        });

        it('hands a fresh miss to the live path, so it toasts', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { store, handleGameLogNotification } = setup();
            await handleGameLogNotification(logEntry(invite, 30 * 1000));
            expect(store.handleNotification).toHaveBeenCalledWith({ json: invite, fromGameLog: true });
            expect(store.applyNotification).not.toHaveBeenCalled();
        });

        it('recovers an older miss quietly: stored, listed and marked unseen', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { store, handleGameLogNotification } = setup();
            await handleGameLogNotification(logEntry(invite, 10 * MINUTE));
            expect(store.handleNotification).not.toHaveBeenCalled();
            const recovered = { ...invite, applied: true };
            expect(store.applyNotification).toHaveBeenCalledWith(invite);
            expect(mocks.database.addNotificationToDatabase).toHaveBeenCalledWith(recovered);
            expect(store.notificationTable.value.data).toEqual([recovered]);
            expect(store.unseenNotifications.value).toEqual(['not_1']);
            expect(store.uiStore.notifyMenu).toHaveBeenCalledWith('notification', 'invite');
        });

        // The server takes back what a line added when the line's writes fail, and only that, so a notification
        // that arrived another way meanwhile stays. Passing proves the handler names the one it added, by either
        // path, and nothing when it added none.
        it('answers the notification it added, and nothing when it added none', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { store, handleGameLogNotification } = setup();
            store.handleNotification.mockImplementation((args) => {
                store.notificationTable.value.data.push({ ...args.json, live: true });
            });
            await expect(handleGameLogNotification(logEntry(invite, 30 * 1000))).resolves.toEqual({
                ...invite,
                live: true
            });
            const quiet = await handleGameLogNotification(logEntry({ ...invite, id: 'not_3' }, 10 * MINUTE));
            expect(quiet).toBe(toRaw(store.notificationTable.value.data)[1]);
            mocks.database.hasNotification.mockResolvedValue(true);
            await expect(handleGameLogNotification(logEntry({ ...invite, id: 'not_2' }))).resolves.toBeUndefined();
        });

        it('does not mark it unseen twice', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { store, handleGameLogNotification } = setup();
            store.unseenNotifications.value.push('not_1');
            await handleGameLogNotification(logEntry(invite, 10 * MINUTE));
            expect(store.unseenNotifications.value).toEqual(['not_1']);
        });

        it('does not replay the logs while the client resyncs', async () => {
            globalThis.LogWatcher = { GetNotificationLog: vi.fn().mockResolvedValue([]) };
            setResyncing(true);
            try {
                const { backfillNotificationsFromGameLog } = setup();
                await backfillNotificationsFromGameLog();
            } finally {
                setResyncing(false);
            }
            expect(globalThis.LogWatcher.GetNotificationLog).not.toHaveBeenCalled();
        });

        it('logs a failure instead of throwing', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            mocks.database.hasNotification.mockRejectedValue(new Error('db down'));
            const { handleGameLogNotification } = setup();
            await expect(handleGameLogNotification(logEntry(invite))).resolves.toBeUndefined();
            expect(error).toHaveBeenCalledWith('Failed to process a game log notification:', expect.any(Error));
        });
    });

    describe('backfillNotificationsFromGameLog', () => {
        it('replays the last 14 days of game-log notifications', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const dt = new Date(Date.now() - 3 * 24 * 60 * MINUTE).toISOString();
            globalThis.LogWatcher = {
                GetNotificationLog: vi.fn().mockResolvedValue([['log.txt', dt, 'notification', 'raw']])
            };
            mocks.parseLogNotification.mockReturnValue(invite);
            const { store, backfillNotificationsFromGameLog } = setup();
            await backfillNotificationsFromGameLog();

            const [since] = globalThis.LogWatcher.GetNotificationLog.mock.calls[0];
            const days = (Date.now() - Date.parse(since)) / (24 * 60 * MINUTE);
            expect(days).toBeCloseTo(14, 1);
            expect(mocks.parseLogNotification).toHaveBeenCalledWith('raw');
            expect(store.applyNotification).toHaveBeenCalledWith(invite);
        });

        it('logs a failure instead of throwing', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            globalThis.LogWatcher = { GetNotificationLog: vi.fn().mockRejectedValue(new Error('no logs')) };
            const { backfillNotificationsFromGameLog } = setup();
            await expect(backfillNotificationsFromGameLog()).resolves.toBeUndefined();
            expect(error).toHaveBeenCalledWith(
                'Failed to backfill notifications from the game log:',
                expect.any(Error)
            );
        });
    });
});
