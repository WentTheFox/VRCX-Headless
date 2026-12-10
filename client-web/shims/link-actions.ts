/**
 * The web client's link actions (`shared/link/actions.ts`): each one a call
 * into upstream, which the link itself may not import. The desktop client
 * reuses these builders.
 *
 * Upstream's stores are imported when an action runs, not when this module
 * loads: the link is installed before the app is, and the stores need the
 * app's Pinia.
 */
import { toast } from 'vue-sonner';

import type { LinkActions, LinkState } from '../../shared/link/actions.ts';
import { applyObserved, type ObservedActions, type ObservedAppliers } from '../../shared/link/observed.ts';
import type { RowRouter } from '../../shared/link/row-router.ts';
import type { PipelineStandIn } from '../../shared/link/stand-in.ts';
import { watchState } from '../../vrcx/src/services/watchState.js';
import { setResyncing } from '../../vrcx/src/shared/utils/resyncState.js';
import { handleConfigFrame, revalidateConfigCache } from './config-sync.ts';
import { withServerWrittenNotifications } from './notification-write-scope.ts';
import { clientId as webClientId } from './rpc-client.ts';

const signedInWithFriends = () => watchState.isLoggedIn && watchState.isFriendsLoaded;

/** Loads the user's group instances and applies them, as upstream's polling loop does. */
export async function loadGroupInstances() {
    const [{ groupRequest }, { handleGroupUserInstances }] = await Promise.all([
        import('../../vrcx/src/api/index.ts'),
        import('../../vrcx/src/coordinators/groupCoordinator.js')
    ]);
    handleGroupUserInstances(await groupRequest.getUsersGroupInstances());
}

/**
 * The catch-up a client runs after a gap the channel could not replay:
 * the settings it has cached, read again, then upstream's own refresh after
 * an unexpected pipeline close, plus the group instances, which only the
 * server polls. Only the settings while signed out: the sign-in loads the
 * rest.
 */
export async function interimCatchUp() {
    await revalidateConfigCache().catch((err) => console.error('Could not re-read settings:', err));
    if (!signedInWithFriends()) {
        return;
    }
    const [{ useNotificationStore }, { useFriendStore }] = await Promise.all([
        import('../../vrcx/src/stores/notification/index.js'),
        import('../../vrcx/src/stores/friend.js')
    ]);
    useNotificationStore().refreshNotifications();
    await Promise.all([
        useFriendStore().refreshFriends(),
        loadGroupInstances().catch((err) => console.error('Could not load group instances:', err))
    ]);
}

export async function setPipelineConnected(connected: boolean) {
    const { wsState } = await import('../../vrcx/src/services/websocket.js');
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
        import('../../vrcx/src/coordinators/userCoordinator.js'),
        import('../../vrcx/src/coordinators/groupCoordinator.js'),
        import('../../vrcx/src/stores/notification/index.js'),
        import('../../vrcx/src/stores/user.js')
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
        withServerWrittenNotifications,
        setResyncMute: (muted) => setResyncing(muted)
    };
}

export function buildWebLinkActions({
    standIn,
    onProtocolMismatch,
    onSessionEnded,
    onStateChange = () => {},
    clientId = webClientId,
    rowRouter
}: {
    standIn: PipelineStandIn;
    /** The database shim's row router, which shows pushed rows and re-reads changed sets. */
    rowRouter: Pick<RowRouter, 'applyRow' | 'applyChanged'>;
    /** The id this client names itself with, so it can ignore what it fetched itself. */
    clientId?: string;
    onProtocolMismatch: LinkActions['onProtocolMismatch'];
    onSessionEnded: () => void;
    onStateChange?: (state: LinkState) => void;
}): LinkActions {
    const observed = buildObservedActions(clientId);
    return {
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
        applyChanged: (message) => rowRouter.applyChanged(message),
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
        interimCatchUp,
        toast: (level, text) => toast[level](text),
        onProtocolMismatch,
        onSessionEnded
    };
}
