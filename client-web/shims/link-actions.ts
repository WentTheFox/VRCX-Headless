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
import type { PipelineStandIn } from '../../shared/link/stand-in.ts';
import { watchState } from '../../vrcx/src/services/watchState.js';
import { handleConfigFrame, revalidateConfigCache } from './config-sync.ts';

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

export function buildWebLinkActions({
    standIn,
    onProtocolMismatch,
    onSessionEnded,
    onStateChange = () => {}
}: {
    standIn: PipelineStandIn;
    onProtocolMismatch: LinkActions['onProtocolMismatch'];
    onSessionEnded: () => void;
    onStateChange?: (state: LinkState) => void;
}): LinkActions {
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
        interimCatchUp,
        toast: (level, text) => toast[level](text),
        onProtocolMismatch,
        onSessionEnded
    };
}
