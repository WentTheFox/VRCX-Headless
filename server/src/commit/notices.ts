/**
 * What the server did on the user's behalf, sent to every client as a
 * `notice` (docs/specs/single-owner-sync/05-commit-gate.md).
 *
 * Upstream raises a toast in the same code that acts. Once only the server
 * acts, that toast fires only on the server, which has no screen, so the
 * server's toast stand-in (`server/src/shims/toast.ts`) hands each toast to
 * {@link relayToast}, and a toast whose text matches one of these patterns is
 * published as well as logged. The texts are fixed English strings in
 * upstream; `server/test/contract/relayed-toasts.test.ts` fails when one no
 * longer matches.
 *
 * The inventory-bundle and free-store checks run only in the server's polling
 * loop, and open a dialog rather than a toast. {@link watchDialogNotices}
 * watches the two dialogs' state and publishes each item the first time it
 * appears there, for every client to show in its own dialog.
 *
 * Other server toasts, such as API errors from its own polling, stay in the log.
 */
import { watch } from 'vue';

import type { FreeStoreItemDialog, InventoryBundleDialog } from '../upstream/notification.d.ts';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

/** The toasts every client shows. */
export const RELAYED_TOASTS: readonly RegExp[] = [
    /^Auto invite sent to /,
    /^Auto declined friend request from /,
    /^Status automatically changed to /,
    /^Old print automatically deleted: /
];

/** The most items one dialog notice carries (the message schema's limit); more go in further notices. */
const MAX_ITEMS = 500;

/** The longest text a notice carries (the message schema's limit). */
const MAX_TEXT = 500;

/** The hub's `publish`: a notice as `shared/protocol/messages.ts` describes it, without its `seq`. */
export type PublishNotice = (message: { t: 'notice'; kind: string; [key: string]: unknown }) => unknown;

let publish: PublishNotice | null = null;

/** Connects the notices to the sync hub; null disconnects them. */
export function setNoticePublisher(next: PublishNotice | null): void {
    publish = next;
}

/** Whether a toast with this text is one every client shows. */
export function isRelayedToast(text: string): boolean {
    return RELAYED_TOASTS.some((pattern) => pattern.test(text));
}

/** Publishes a toast the server raised, when it is one every client shows. */
export function relayToast(level: ToastLevel, text: string): void {
    if (publish === null || !isRelayedToast(text)) {
        return;
    }
    publish({ t: 'notice', kind: 'toast', level, text: text.slice(0, MAX_TEXT) });
}

export type DialogNoticeKind = 'inventoryBundles' | 'freeStoreItems';

/**
 * Publishes the items of each dialog that has not been published before, while
 * the dialog is open. On the server nobody closes it, so a later check adds to
 * the list; the ids already sent tell the new items apart.
 *
 * @returns Stops watching
 */
export function watchDialogNotices(dialogs: {
    inventoryBundleDialog: InventoryBundleDialog;
    freeStoreItemDialog: FreeStoreItemDialog;
}): () => void {
    const stops = [
        watchDialog('inventoryBundles', () => dialogs.inventoryBundleDialog.value, 'bundles'),
        watchDialog('freeStoreItems', () => dialogs.freeStoreItemDialog.value, 'listings')
    ];
    return () => {
        for (const stop of stops) {
            stop();
        }
    };
}

function watchDialog(kind: DialogNoticeKind, dialog: () => { visible: boolean }, field: string): () => void {
    const sent = new Set<string>();
    return watch(
        () => {
            const state = dialog();
            const items: unknown = state?.visible ? state[field] : null;
            return Array.isArray(items) ? [...items] : [];
        },
        (items) => {
            const fresh = items.filter(
                (item): item is { id: string } =>
                    typeof item?.id === 'string' && item.id.length > 0 && !sent.has(item.id)
            );
            if (fresh.length === 0 || publish === null) {
                return;
            }
            for (const item of fresh) {
                sent.add(item.id);
            }
            for (let start = 0; start < fresh.length; start += MAX_ITEMS) {
                // Plain copies: the dialog's items are reactive proxies.
                const chunk = JSON.parse(JSON.stringify(fresh.slice(start, start + MAX_ITEMS)));
                publish({ t: 'notice', kind, items: chunk });
            }
        },
        { deep: true, flush: 'sync' }
    );
}
