/**
 * Sends each client the pipeline notifications the server has handled, as
 * `notification` messages, instead of the raw frames
 * (docs/specs/single-owner-sync/05-commit-gate.md).
 *
 * Only the server makes the automatic replies (accepting an invite request,
 * declining a friend request), so a client must never run upstream's
 * `handlePipelineNotification`. Clients receive the notification after the
 * server's handler has run and pass it to `handleNotification` alone.
 *
 * The store's action is wrapped in place: `services/websocket.js` calls it
 * through the store object, so no upstream edit is needed.
 */
import type { HandlePipelineNotification } from '../upstream/notification.d.ts';

export type NotificationRelayStore = { handlePipelineNotification: HandlePipelineNotification };

export type PublishNotification = (message: { t: 'notification'; json: unknown }) => unknown;

/**
 * @param beforeHandle Runs before upstream's handler, such as switching off
 *   a temporary auto-accept list whose time is up, so no reply reads it on
 * @returns Restores the store's own action
 */
export function installNotificationRelay(
    store: NotificationRelayStore,
    publish: PublishNotification,
    beforeHandle: () => void = () => {}
): () => void {
    const original = store.handlePipelineNotification;
    const wrapped: HandlePipelineNotification = function (this: unknown, args) {
        try {
            beforeHandle();
            return original.call(this, args);
        } finally {
            // After the handler, so a reply it started is already on its way when a client shows the notification.
            publish({ t: 'notification', json: args?.json });
        }
    };
    store.handlePipelineNotification = wrapped;
    return () => {
        if (store.handlePipelineNotification === wrapped) {
            store.handlePipelineNotification = original;
        }
    };
}
