/**
 * How a client applies an `observed` message: the objects the server, or
 * another client, fetched from VRChat, applied with the upstream function
 * the fetching process applied them with. The link imports nothing from
 * upstream; the client's seam shims supply the functions.
 *
 * Four rules:
 * - nothing is applied while the client is signed out (its own sign-in loads
 * the state), and a current user only when it is the signed-in one:
 * `applyCurrentUser` on a signed-out client runs the first-login flow and
 * leaves it half signed in;
 * - a notification is not written again: the server wrote it, and the
 * client's database shim answers its two writes with nothing while the
 * apply runs;
 * - the server's catch-up after it lost VRChat's pipeline is applied with
 * alerts muted, since every client missed the same frames and would
 * otherwise announce what changed meanwhile as if it had just happened;
 * - a message about this client's own request is ignored: it applied the
 * answer itself.
 */
import type { ObservedType } from '../protocol/messages.ts';

/** The upstream functions observed objects are applied with. */
export type ObservedAppliers = {
    applyUser: (json: any) => unknown;
    applyCurrentUser: (json: any) => unknown;
    applyPublicProfile: (json: any) => unknown;
    applyGroup: (json: any) => unknown;
    handleGroupList: (args: { json: any[] }) => unknown;
    handleNotification: (args: { json: any; params: { notificationId: unknown } }) => unknown;
    handleNotificationV2: (args: { json: any; params: { notificationId: unknown } }) => unknown;
    handleGroupUserInstances: (args: { json: any }) => unknown;
};

export type ObservedActions = {
    /** This client's id, as the server names it in `by`. */
    clientId: string;
    isSignedIn: () => boolean;
    currentUserId: () => string | null;
    /** Upstream's functions: a promise until they have loaded, then the functions themselves. */
    appliers: () => ObservedAppliers | Promise<ObservedAppliers>;
    /** Runs `fn` with the client's notification writes answered empty: the server has written them. */
    withServerWrittenNotifications: <T>(fn: () => T) => T;
    /** Mutes or unmutes alerts, as a resync does. */
    setResyncMute: (muted: boolean) => void;
};

/** Muted catch-up messages still applying, per client: the mute ends when the last one settles. */
const mutedApplies = new WeakMap<ObservedActions, number>();

function mute(actions: ObservedActions) {
    const count = mutedApplies.get(actions) ?? 0;
    mutedApplies.set(actions, count + 1);
    if (count === 0) {
        actions.setResyncMute(true);
    }
}

function unmute(actions: ObservedActions) {
    const count = (mutedApplies.get(actions) ?? 1) - 1;
    mutedApplies.set(actions, count);
    if (count === 0) {
        actions.setResyncMute(false);
    }
}

const notificationArgs = (json: any) => ({ json, params: { notificationId: json?.id } });

/** One call per item, each separately, so one bad item does not stop the rest. */
function applyCalls(
    message: Pick<ObservedType, 'kind' | 'items'>,
    fns: ObservedAppliers,
    actions: ObservedActions
): (() => unknown)[] {
    const items: any[] = message.items;
    switch (message.kind) {
        case 'user':
            // As the friends list and the search do: an entry without a name is garbage.
            return items.filter((json) => json?.displayName).map((json) => () => fns.applyUser(json));
        case 'currentUser': {
            const own = actions.currentUserId();
            return items
                .filter((json) => own !== null && json?.id === own)
                .map((json) => () => fns.applyCurrentUser(json));
        }
        case 'publicProfile':
            return items.map((json) => () => fns.applyPublicProfile(json));
        case 'group':
            return items.map((json) => () => fns.applyGroup(json));
        case 'groupList':
            return [() => fns.handleGroupList({ json: items })];
        case 'notification':
            return items.map(
                (json) => () =>
                    actions.withServerWrittenNotifications(() => fns.handleNotification(notificationArgs(json)))
            );
        case 'hiddenFriendRequest':
            // Not `logPendingFriendRequestImport`, deliberately: it writes a friend-log row,
            // which the server wrote when it applied the same answer; a client sees it at its next load.
            return items.map(
                (json) => () =>
                    actions.withServerWrittenNotifications(() =>
                        fns.handleNotification(notificationArgs({ ...json, type: 'ignoredFriendRequest' }))
                    )
            );
        case 'notificationV2':
            return items.map(
                (json) => () =>
                    actions.withServerWrittenNotifications(() => fns.handleNotificationV2(notificationArgs(json)))
            );
        case 'groupInstances':
            return items.slice(0, 1).map((json) => () => fns.handleGroupUserInstances({ json }));
        default:
            return [];
    }
}

/**
 * Applies one `observed` message under the rules above.
 *
 * @returns Settles once every apply call has, failed ones included
 */
export async function applyObserved(
    message: Pick<ObservedType, 'kind' | 'items' | 'by' | 'catchUp'>,
    actions: ObservedActions
): Promise<void> {
    if (message.by !== null && message.by === actions.clientId) {
        return;
    }
    if (!actions.isSignedIn()) {
        return;
    }
    const muted = message.catchUp === true;
    if (muted) {
        mute(actions);
    }
    try {
        // Once loaded, the applies run in the dispatch itself, so `observed` and `vrc`
        // frames take effect in the order they arrived (each arrives in a task of its
        // own). Only the first message after the client starts waits for the load, and
        // a `vrc` frame may overtake it then.
        const loaded = actions.appliers();
        const fns = loaded instanceof Promise ? await loaded : loaded;
        // Checked again: the sign-in may have ended while the functions loaded.
        if (!actions.isSignedIn()) {
            return;
        }
        const results = applyCalls(message, fns, actions).map((call) => {
            try {
                return Promise.resolve(call());
            } catch (err) {
                return Promise.reject(err);
            }
        });
        for (const result of await Promise.allSettled(results)) {
            if (result.status === 'rejected') {
                console.error(`Could not apply an observed ${message.kind}:`, result.reason);
            }
        }
    } finally {
        if (muted) {
            unmute(actions);
        }
    }
}
