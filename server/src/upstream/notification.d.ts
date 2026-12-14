import type { Ref } from 'vue';

/**
 * The notification store's handlers for the REST answers and game-log lines
 * the server observes, and the dialog state its notices set.
 */

/**
 * Upstream annotates only `@param args`.
 *
 * @upstream stores/notification/index.js useNotificationStore().handleNotification
 * @contract existence-only
 */
export type HandleNotification = (args: { json: object }) => unknown;

/**
 * Upstream annotates only `@param args`.
 *
 * @upstream stores/notification/index.js useNotificationStore().handleNotificationV2
 * @contract existence-only
 */
export type HandleNotificationV2 = (args: { json: object }) => unknown;

/**
 * A pipeline notification's automatic replies. Upstream annotates only `@param args`.
 *
 * @upstream stores/notification/index.js useNotificationStore().handlePipelineNotification
 * @contract existence-only
 */
export type HandlePipelineNotification = (args: { json: any; params?: unknown }) => unknown;

/**
 * A `notification` game-log line. The fork's overlay module, hooked into the
 * store by a patch. Answers the notification it recovered and added, if any.
 *
 * @upstream stores/notification/index.js useNotificationStore().handleGameLogNotification
 */
export type HandleGameLogNotification = (gameLog: { dt: string; json: string }) => Promise<object | undefined>;

/** @upstream stores/notification/index.js useNotificationStore().inventoryBundleDialog */
export type InventoryBundleDialog = Ref<{ visible: boolean; bundles: unknown[] }>;

/** @upstream stores/notification/index.js useNotificationStore().freeStoreItemDialog */
export type FreeStoreItemDialog = Ref<{ visible: boolean; listings: unknown[] }>;
