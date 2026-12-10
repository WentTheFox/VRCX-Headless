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

import type { LinkActions, LinkState } from '../../shared/link/actions.ts';
import type { PipelineStandIn } from '../../shared/link/stand-in.ts';
import { AppDebug } from '../../vrcx/src/services/appConfig.js';
import { watchState } from '../../vrcx/src/services/watchState.js';
import { isResyncing, setResyncing } from '../../vrcx/src/shared/utils/resyncState.js';
import { handleConfigFrame, revalidateConfigCache } from './config-sync.ts';
import { runLoginLoaders } from './resync-loaders.ts';

/** Loads the user's group instances and applies them, as upstream's polling loop does. */
export async function loadGroupInstances() {
    const [{ groupRequest }, { handleGroupUserInstances }] = await Promise.all([
        import('../../vrcx/src/api/index.ts'),
        import('../../vrcx/src/coordinators/groupCoordinator.js')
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
        import('../../vrcx/src/coordinators/friendSyncCoordinator.js'),
        import('../../vrcx/src/plugins/i18n.js')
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
        import('../../vrcx/src/coordinators/searchIndexCoordinator.js'),
        import('../../vrcx/src/coordinators/friendSyncCoordinator.js'),
        import('../../vrcx/src/stores/friend.js')
    ]);
    const friendStore = useFriendStore();
    for (const ctx of friendStore.friends.values()) {
        syncFriendSearchIndex(ctx);
    }
    await friendStore.tryApplyFriendOrder();
    await friendStore.getAllUserStats();
    await seedFriendOnlineSince(friendStore);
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
    | 'waitForOutbox'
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
        setResyncing,
        // Devices have no outbox until they write through the server.
        waitForOutbox: async () => {},
        rereadConfig: async () => {
            await revalidateConfigCache();
        },
        isGameRunning: async () => false,
        isFriendsLoaded: () => watchState.isFriendsLoaded,
        reloadCurrentUser: async () => {
            const { getCurrentUser } = await import('../../vrcx/src/coordinators/userCoordinator.js');
            await getCurrentUser();
        },
        runInitFriendsListFlow: runInitFriendsListFlowSignedIn,
        refreshFriends: async () => {
            const { useFriendStore } = await import('../../vrcx/src/stores/friend.js');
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
            const { useFriendStore } = await import('../../vrcx/src/stores/friend.js');
            await useFriendStore().initFriendLogHistoryTable();
        },
        initNotifications: async () => {
            const { useNotificationStore } = await import('../../vrcx/src/stores/notification/index.js');
            await useNotificationStore().initNotifications();
        }
    };
}

export async function setPipelineConnected(connected: boolean) {
    const { wsState } = await import('../../vrcx/src/services/websocket.js');
    wsState.connected = connected;
}

export function buildWebLinkActions({
    standIn,
    onProtocolMismatch,
    onSessionEnded,
    onStateChange = () => {},
    isGameRunning
}: {
    standIn: PipelineStandIn;
    onProtocolMismatch: LinkActions['onProtocolMismatch'];
    onSessionEnded: () => void;
    onStateChange?: (state: LinkState) => void;
    /** The desktop's: whether its game is running. */
    isGameRunning?: () => Promise<boolean>;
}): LinkActions {
    const resync = buildResyncActions();
    return {
        ...resync,
        ...(isGameRunning ? { isGameRunning } : {}),
        applyVrcFrame: (raw) => standIn.deliver(raw),
        applyConfig: (message) => {
            // Unversioned settings (version 0) apply in the order they arrive.
            handleConfigFrame({
                key: message.key,
                method: message.removed ? 'remove' : 'set',
                ...('value' in message ? { value: message.value } : {})
            });
        },
        applyObserved: (message) => {
            // A client that is not signed in loads the same state when it signs in.
            if (!watchState.isLoggedIn) {
                return;
            }
            if (message.kind === 'groupInstances' && message.items.length > 0) {
                void import('../../vrcx/src/coordinators/groupCoordinator.js')
                    .then(({ handleGroupUserInstances }) => handleGroupUserInstances({ json: message.items[0] }))
                    .catch((err) => console.error('Could not apply group instances:', err));
                return;
            }
            console.warn('Sync: no handler for observed kind', message.kind);
        },
        applyNotification: () => {
            console.warn('Sync: notification message received, but the server does not send them yet');
        },
        applyNotice: () => {
            console.warn('Sync: notice message received, but the server does not send them yet');
        },
        setPipelineConnected: (connected) => {
            void setPipelineConnected(connected).catch(() => {});
        },
        isSignedIn: () => watchState.isLoggedIn,
        onStateChange,
        toast: (level, text) => toast[level](text),
        onProtocolMismatch,
        onSessionEnded
    };
}
