/**
 * The web client's link actions (`shared/link/actions.ts`): each one a call
 * into upstream, which the link itself may not import. The desktop client
 * reuses these builders.
 *
 * Upstream's stores are imported when an action runs, not when this module
 * loads: the link is installed before the app is, and the stores need the
 * app's Pinia.
 */
import { watch } from 'vue';
import { toast } from 'vue-sonner';

import type { LinkActions, LinkState, ToastLevel } from '../../shared/link/actions.ts';
import { applyObserved, type ObservedActions, type ObservedAppliers } from '../../shared/link/observed.ts';
import type { RowRouter } from '../../shared/link/row-router.ts';
import type { PipelineStandIn } from '../../shared/link/stand-in.ts';
import type { NoticeType } from '../../shared/protocol/messages.ts';
import { OLD_PRINT_DELETED_TOAST } from '../../shared/protocol/relayed-toasts.ts';
import { AppDebug } from '../../vrcx-patched/src/services/appConfig.js';
import { watchState } from '../../vrcx-patched/src/services/watchState.js';
import { isResyncing, setResyncing } from '../../vrcx-patched/src/shared/utils/resyncState.js';
import { handleConfigFrame, revalidateConfigCache } from './config-sync.ts';
import { runLoginLoaders } from './resync-loaders.ts';
import { clientId as webClientId } from './rpc-client.ts';
import type { ServerTempAutoAccept } from './temp-auto-accept-core.ts';

/** Loads the user's group instances and applies them, as upstream's polling loop does. */
export async function loadGroupInstances() {
    const [{ groupRequest }, { handleGroupUserInstances }] = await Promise.all([
        import('../../vrcx-patched/src/api/index.ts'),
        import('../../vrcx-patched/src/coordinators/groupCoordinator.js')
    ]);
    handleGroupUserInstances(await groupRequest.getUsersGroupInstances());
}

/**
 * Loads the group instances each time a sign-in finishes. Upstream loads
 * them only in its polling loop, which runs on the server, and the server
 * does not replay its last answer: without this a client shows no group
 * instances until that loop's next poll, up to five minutes. A resync loads
 * them itself, so the friends list it reloads does not load them again.
 * Returns a function that stops watching.
 */
export function loadGroupInstancesOnSignIn(load: () => Promise<void>): () => void {
    return watch(
        () => watchState.isLoggedIn && watchState.isFriendsLoaded,
        (signedIn) => {
            if (signedIn && !isResyncing()) {
                void load();
            }
        }
    );
}

/**
 * Upstream's friends-list flow, as at sign-in, but with its logout branch
 * off: a resync that fails leaves the user signed in, and "friends loaded"
 * still false, which is how the resync sees the failure.
 */
export async function runInitFriendsListFlowSignedIn() {
    const [{ runInitFriendsListFlow }, { i18n }] = await Promise.all([
        import('../../vrcx-patched/src/coordinators/friendSyncCoordinator.js'),
        import('../../vrcx-patched/src/plugins/i18n.js')
    ]);
    const previous = AppDebug.dontLogMeOut;
    AppDebug.dontLogMeOut = true;
    try {
        await runInitFriendsListFlow(i18n.global.t);
    } finally {
        AppDebug.dontLogMeOut = previous;
    }
}

/** What the friends-list flow does once the friends are loaded, for the desktop form, which loads them itself. */
export async function runFriendsListLaterSteps() {
    const [{ syncFriendSearchIndex }, { seedFriendOnlineSince }, { useFriendStore }] = await Promise.all([
        import('../../vrcx-patched/src/coordinators/searchIndexCoordinator.js'),
        import('../../vrcx-patched/src/coordinators/friendSyncCoordinator.js'),
        import('../../vrcx-patched/src/stores/friend.js')
    ]);
    const friendStore = useFriendStore();
    for (const ctx of friendStore.friends.values()) {
        syncFriendSearchIndex(ctx);
    }
    await friendStore.tryApplyFriendOrder();
    await friendStore.getAllUserStats();
    await seedFriendOnlineSince(friendStore);
}

/**
 * The resync and the server's tagged catch-up both mute alerts through one
 * flag; each holds its own reason, so one ending does not unmute the other.
 * `held` covers a notification delivered while muted whose store loads
 * after the mute has ended.
 */
const muteReasons = { resync: false, catchUp: false, held: false };

function setMute(reason: keyof typeof muteReasons, muted: boolean) {
    muteReasons[reason] = muted;
    setResyncing(muteReasons.resync || muteReasons.catchUp || muteReasons.held);
}

/** No sign-in in progress: signed out, or signed in with the friends list loaded. */
const signInSettled = () => !watchState.isLoggedIn || watchState.isFriendsLoaded;

/**
 * Resolves once no sign-in is in progress. A resync waits for it, so it
 * never runs the friends-list flow beside the sign-in's own. Rejects, and
 * stops watching, when `signal` aborts.
 */
export function untilSignInSettled(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason);
    }
    if (signInSettled()) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            stop();
            reject(signal.reason);
        };
        const stop = watch(
            () => signInSettled(),
            (done) => {
                if (done) {
                    stop();
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                }
            }
        );
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** The resync's actions (`shared/link/resync.ts`). A browser never has a game running. */
export function buildResyncActions(): Pick<
    LinkActions,
    | 'untilSignInSettled'
    | 'setResyncing'
    | 'rereadConfig'
    | 'isGameRunning'
    | 'isFriendsLoaded'
    | 'reloadCurrentUser'
    | 'runInitFriendsListFlow'
    | 'refreshFriends'
    | 'runFriendsListLaterSteps'
    | 'runLoginLoaders'
    | 'loadGroupInstances'
    | 'reloadTable'
    | 'initFriendLogHistoryTable'
    | 'initNotifications'
> {
    return {
        untilSignInSettled,
        setResyncing: (resyncing) => setMute('resync', resyncing),
        rereadConfig: async (epoch) => {
            await revalidateConfigCache(epoch);
        },
        isGameRunning: async () => false,
        isFriendsLoaded: () => watchState.isFriendsLoaded,
        reloadCurrentUser: async () => {
            const { getCurrentUser } = await import('../../vrcx-patched/src/coordinators/userCoordinator.js');
            await getCurrentUser();
        },
        runInitFriendsListFlow: runInitFriendsListFlowSignedIn,
        refreshFriends: async () => {
            const { useFriendStore } = await import('../../vrcx-patched/src/stores/friend.js');
            await useFriendStore().refreshFriends();
        },
        runFriendsListLaterSteps,
        runLoginLoaders,
        loadGroupInstances: async () => {
            await loadGroupInstances().catch((err) => console.error('Could not load group instances:', err));
        },
        reloadTable: async (table) => {
            const { reloadFeedTable, reloadGameLogTable } = await import('./table-reload.ts');
            await (table === 'feed' ? reloadFeedTable() : reloadGameLogTable());
        },
        initFriendLogHistoryTable: async () => {
            const { useFriendStore } = await import('../../vrcx-patched/src/stores/friend.js');
            await useFriendStore().initFriendLogHistoryTable();
        },
        initNotifications: async () => {
            const { useNotificationStore } = await import('../../vrcx-patched/src/stores/notification/index.js');
            await useNotificationStore().initNotifications();
        }
    };
}

export async function setPipelineConnected(connected: boolean) {
    const { wsState } = await import('../../vrcx-patched/src/services/websocket.js');
    wsState.connected = connected;
}

let appliers: Promise<ObservedAppliers> | null = null;
/** The appliers once loaded, so an observed message applies without waiting a turn. */
let loadedAppliers: ObservedAppliers | null = null;
/** Set once the appliers have loaded; the rules read the current user only after that. */
let userStore: { currentUser?: { id?: unknown } } | null = null;

/** Upstream's apply functions, loaded once the app's Pinia exists. */
function loadObservedAppliers(): Promise<ObservedAppliers> {
    appliers ??= Promise.all([
        import('../../vrcx-patched/src/coordinators/userCoordinator.js'),
        import('../../vrcx-patched/src/coordinators/groupCoordinator.js'),
        import('../../vrcx-patched/src/stores/notification/index.js'),
        import('../../vrcx-patched/src/stores/user.js')
    ]).then(([users, groups, notifications, user]) => {
        const notificationStore = notifications.useNotificationStore();
        userStore = user.useUserStore();
        const fns: ObservedAppliers = {
            applyUser: users.applyUser,
            applyCurrentUser: users.applyCurrentUser,
            applyPublicProfile: users.applyPublicProfile,
            applyGroup: groups.applyGroup,
            handleGroupList: groups.handleGroupList,
            handleNotification: (args) => notificationStore.handleNotification(args),
            handleNotificationV2: (args) => notificationStore.handleNotificationV2(args),
            handleGroupUserInstances: groups.handleGroupUserInstances
        };
        loadedAppliers = fns;
        return fns;
    });
    appliers.catch(() => {
        appliers = null;
    });
    return appliers;
}

/** What the link's `observed` rules need from this client (`shared/link/observed.ts`). */
export function buildObservedActions(clientId: string): ObservedActions {
    return {
        clientId,
        isSignedIn: () => watchState.isLoggedIn,
        currentUserId: () => {
            const id = userStore?.currentUser?.id;
            return typeof id === 'string' ? id : null;
        },
        appliers: () => loadedAppliers ?? loadObservedAppliers(),
        setResyncMute: (muted) => setMute('catchUp', muted)
    };
}

/**
 * A notification the server has handled: shown and stored as upstream's
 * handler does, but never through `handlePipelineNotification`, whose
 * automatic replies only the server makes. Its writes are the server's, so
 * the database shim sends none of them.
 */
export async function applyServerNotification(json: unknown, { muted = false }: { muted?: boolean } = {}) {
    if (json === null || typeof json !== 'object') {
        return;
    }
    const { useNotificationStore } = await import('../../vrcx-patched/src/stores/notification/index.js');
    const notificationStore = useNotificationStore();
    const id = (json as { id?: unknown }).id;
    // Muted as it was when it was delivered: a resync hands its held notifications on just before it unmutes, and
    // the store loads after that. Its alerts run synchronously, inside this call.
    const holdMute = muted && !muteReasons.held;
    if (holdMute) {
        setMute('held', true);
    }
    try {
        notificationStore.handleNotification({ json, params: { notificationId: id } });
    } finally {
        if (holdMute) {
            setMute('held', false);
        }
    }
}

const showToast = (level: ToastLevel, text: string) => toast[level](text);

/** Something the server did on the user's behalf: shown as upstream would have shown it, had it run here. */
export function applyNotice(message: NoticeType, show: (level: ToastLevel, text: string) => void) {
    if (message.kind === 'toast') {
        show(message.level, message.text);
        if (OLD_PRINT_DELETED_TOAST.test(message.text)) {
            // The server deleted a print this client may still list.
            void refreshPrintTable().catch((err) => console.error('Could not refresh the prints:', err));
        }
        return;
    }
    void mergeDialogItems(message.kind, message.items).catch((err) =>
        console.error('Could not show what the server found:', err)
    );
}

async function refreshPrintTable() {
    const { useGalleryStore } = await import('../../vrcx-patched/src/stores/gallery.js');
    await useGalleryStore().refreshPrintTable();
}

/** Where each dialog notice's items go: the notification store's dialog and its list. */
const DIALOG_LISTS = {
    inventoryBundles: { dialog: 'inventoryBundleDialog', list: 'bundles' },
    freeStoreItems: { dialog: 'freeStoreItemDialog', list: 'listings' }
} as const;

/**
 * Shows the items the server's inventory or store check found in this
 * client's own dialog: those it does not hold already, as upstream adds a
 * later check's items to an open dialog.
 */
export async function mergeDialogItems(kind: keyof typeof DIALOG_LISTS, items: { id: string }[]) {
    const { useNotificationStore } = await import('../../vrcx-patched/src/stores/notification/index.js');
    const target = DIALOG_LISTS[kind];
    const dialog = useNotificationStore()[target.dialog] as { visible: boolean } & Record<string, unknown>;
    const held: { id?: unknown }[] =
        dialog.visible && Array.isArray(dialog[target.list]) ? (dialog[target.list] as []) : [];
    const ids = new Set(held.map((item) => item?.id));
    const fresh = items.filter((item) => !ids.has(item.id));
    if (fresh.length === 0) {
        return;
    }
    dialog[target.list] = [...held, ...fresh];
    dialog.visible = true;
}

export function buildWebLinkActions({
    standIn,
    onProtocolMismatch,
    onSessionEnded,
    onStateChange = () => {},
    clientId = webClientId,
    rowRouter,
    isGameRunning,
    tempAutoAccept
}: {
    standIn: PipelineStandIn;
    /** The database shim's row router, which shows pushed rows and re-reads changed sets. */
    rowRouter: Pick<RowRouter, 'applyRow' | 'applyChanged'>;
    /** The id this client names itself with, so it can ignore what it fetched itself. */
    clientId?: string;
    onProtocolMismatch: LinkActions['onProtocolMismatch'];
    onSessionEnded: () => void;
    onStateChange?: (state: LinkState) => void;
    /** The desktop's: whether its game is running. */
    isGameRunning?: () => Promise<boolean>;
    /** The server's temporary auto-accept list as this client mirrors it, reloaded on connect and on `changed`. */
    tempAutoAccept?: Pick<ServerTempAutoAccept, 'restoreTempAutoAccept'>;
}): LinkActions {
    const observed = buildObservedActions(clientId);
    const resync = buildResyncActions();
    return {
        ...resync,
        ...(isGameRunning ? { isGameRunning } : {}),
        applyVrcFrame: (raw) => standIn.deliver(raw),
        applyConfig: (message) => {
            // Applied only when newer than the version this client holds.
            handleConfigFrame({
                key: message.key,
                method: message.removed ? 'remove' : 'set',
                version: message.version,
                ...('value' in message ? { value: message.value } : {})
            });
        },
        applyObserved: (message) => {
            void applyObserved(message, observed).catch((err) =>
                console.error('Could not apply observed objects:', err)
            );
        },
        applyRow: (message) => rowRouter.applyRow(message),
        applyChanged: (message) => {
            if (message.set !== 'tempAutoAccept') {
                rowRouter.applyChanged(message);
            } else if (message.by !== clientId) {
                void tempAutoAccept?.restoreTempAutoAccept();
            }
        },
        applyNotification: (json) => {
            void applyServerNotification(json, { muted: isResyncing() }).catch((err) =>
                console.error('Could not apply a notification:', err)
            );
        },
        applyNotice: (message) => applyNotice(message, showToast),
        setPipelineConnected: (connected) => {
            void setPipelineConnected(connected).catch(() => {});
        },
        isSignedIn: () => watchState.isLoggedIn,
        onStateChange: (state) => {
            // A change made while this client was away arrives as no `changed` message.
            if (state === 'connected') {
                void tempAutoAccept?.restoreTempAutoAccept();
            }
            onStateChange(state);
        },
        toast: showToast,
        onProtocolMismatch,
        onSessionEnded
    };
}
