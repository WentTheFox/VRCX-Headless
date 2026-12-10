/**
 * Fork: the game log as a second source for notifications. The live path
 * records when the game received each notification and recovers invite-family
 * ones the pipeline never delivered; the backfill replays the last days of
 * logs after login. Moved out of `src/stores/notification/index.js` unchanged
 * (AGENTS.md §2, invariant 7); the store calls it once from its setup.
 */
import { database } from '../../services/database';
import { watchState } from '../../services/watchState';
import { parseLogNotification } from '../../shared/utils/gameLogNotification';
import { isResyncing } from '../../shared/utils/resyncState';

// Fork-only (CLAUDE.md §5): the game log as a second source for notifications.
// Only the invite family is recovered from it; other types just get their delivery timing recorded.
const GAME_LOG_RECOVERABLE_TYPES = new Set(['invite', 'requestInvite', 'inviteResponse', 'requestInviteResponse']);
// A log line this fresh is a live miss worth a toast; older ones are recovered quietly.
const GAME_LOG_LIVE_WINDOW_MS = 2 * 60 * 1000;
const GAME_LOG_BACKFILL_DAYS = 14;

/**
 * @param {{
 *     userStore: ReturnType<typeof import('../user').useUserStore>;
 *     uiStore: ReturnType<typeof import('../ui').useUiStore>;
 *     notificationTable: import('vue').Ref<{ data: any[] }>;
 *     unseenNotifications: import('vue').Ref<string[]>;
 *     applyNotification: (json: object) => any;
 *     handleNotification: (args: { json: object; fromGameLog?: boolean }) => void;
 * }} store
 */
export function useGameLogNotifications({
    userStore,
    uiStore,
    notificationTable,
    unseenNotifications,
    applyNotification,
    handleNotification
}) {
    /**
     * A `notification` game-log entry: the game received this notification. Records when, and — for the invite
     * family — recovers it if the pipeline never delivered it (server logged out, pipeline down, …). Idempotent:
     * keyed on the notification id, so replaying the same log any number of times changes nothing.
     *
     * @param {{ dt: string; json: string }} gameLog
     * @returns {Promise<object | undefined>} The notification it recovered and added, so the server can take back
     *   exactly that one when the line's writes fail (`server/src/ingest/line-memory.ts`)
     */
    async function handleGameLogNotification(gameLog) {
        if (!watchState.isLoggedIn) {
            return; // the post-login backfill picks these up
        }
        const json = parseLogNotification(gameLog.json);
        if (!json) {
            return;
        }
        const alreadyKnown = () => notificationTable.value.data.some((n) => n.id === json.id);
        try {
            database
                .recordNotificationDelivery({
                    id: json.id,
                    type: json.type,
                    senderUsername: json.senderUsername,
                    createdAt: json.created_at,
                    source: 'log',
                    at: gameLog.dt
                })
                .catch(() => {});
            if (
                !GAME_LOG_RECOVERABLE_TYPES.has(json.type) ||
                json.senderUserId === userStore.currentUser.id ||
                alreadyKnown() ||
                (await database.hasNotification(json.id)) ||
                alreadyKnown() // the pipeline may have delivered it while we awaited the database
            ) {
                return;
            }
            console.warn('Recovered a notification the pipeline never delivered, from the game log:', json);
            if (Date.now() - Date.parse(gameLog.dt) < GAME_LOG_LIVE_WINDOW_MS) {
                handleNotification({ json, fromGameLog: true });
                // Added just now, with no await since it was found missing: it is this call's.
                return notificationTable.value.data.find((n) => n.id === json.id);
            }
            const ref = applyNotification(json);
            if (!unseenNotifications.value.includes(ref.id)) {
                unseenNotifications.value.push(ref.id);
            }
            database.addNotificationToDatabase(ref);
            notificationTable.value.data.push(ref);
            uiStore.notifyMenu('notification', ref.type);
            return ref;
        } catch (err) {
            console.error('Failed to process a game log notification:', err);
        }
    }

    /**
     * Replays the notifications in the local game logs (the last {@link GAME_LOG_BACKFILL_DAYS} days) after login.
     * Needed on top of the live path because the log watcher skips anything older than the last game-log database
     * entry, which a notification received while the pipeline was down usually is. Desktop clients only: the
     * browser has no game log.
     */
    async function backfillNotificationsFromGameLog() {
        if (!(LINUX || WINDOWS)) {
            return;
        }
        // A resync after a sync gap is not a login: the logs were replayed when the session began.
        if (isResyncing()) {
            return;
        }
        try {
            const since = new Date(Date.now() - GAME_LOG_BACKFILL_DAYS * 24 * 60 * 60 * 1000).toISOString();
            const lines = await LogWatcher.GetNotificationLog(since);
            for (const [, dt, , data] of lines) {
                await handleGameLogNotification({ dt, json: data });
            }
        } catch (err) {
            console.error('Failed to backfill notifications from the game log:', err);
        }
    }

    return { handleGameLogNotification, backfillNotificationsFromGameLog };
}
