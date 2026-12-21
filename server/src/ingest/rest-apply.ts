/**
 * Applies a VRChat answer a client fetched through the server to the
 * server's own stores, with the upstream function the client applied it
 * with, so the server derives and commits whatever row or behaviour follows
 * from it, as it does for its own fetches.
 *
 * Each kind reproduces what upstream's call site does to the answer before
 * applying it; `server/test/contract/rest-observation.test.ts` records those
 * call sites and fails when one changes. A notification goes through
 * `handleNotification` only, never the pipeline's handler, which can send
 * requests of its own (automatic replies).
 */
import type { ObservedType } from '../../../shared/protocol/messages.ts';
import type { ApplyGroup, HandleGroupList } from '../upstream/group.d.ts';
import type { HandleNotification, HandleNotificationV2 } from '../upstream/notification.d.ts';
import type {
    ApplyCurrentUser,
    ApplyPublicProfile,
    ApplyUser,
    LogPendingFriendRequestImport
} from '../upstream/user.d.ts';

export type ObservedKind = ObservedType['kind'];

/** The upstream functions the kinds are applied with. */
export type RestApplyFunctions = {
    applyUser: ApplyUser;
    applyCurrentUser: ApplyCurrentUser;
    applyPublicProfile: ApplyPublicProfile;
    applyGroup: ApplyGroup;
    handleGroupList: HandleGroupList;
    handleNotification: HandleNotification;
    handleNotificationV2: HandleNotificationV2;
    logPendingFriendRequestImport: LogPendingFriendRequestImport;
};

const notificationArgs = (json: any) => ({ json, params: { notificationId: json?.id } });

/**
 * Applies the items of one observed answer. The items are VRChat's JSON as
 * the answer carried it; each apply gets its own copy, since upstream's
 * functions change what they are given.
 */
export function applyRestItems(kind: ObservedKind, items: unknown[], fns: RestApplyFunctions): void {
    const copies: any[] = items.map((item) => structuredClone(item));
    switch (kind) {
        case 'user':
            for (const json of copies) {
                // As the friends list and the search do: an entry without a name is garbage.
                if (json?.displayName) {
                    fns.applyUser(json);
                }
            }
            return;
        case 'currentUser':
            for (const json of copies) {
                fns.applyCurrentUser(json);
            }
            return;
        case 'publicProfile':
            for (const json of copies) {
                fns.applyPublicProfile(json);
            }
            return;
        case 'group':
            for (const json of copies) {
                fns.applyGroup(json);
            }
            return;
        case 'groupList':
            fns.handleGroupList({ json: copies });
            return;
        case 'notification':
            for (const json of copies) {
                fns.handleNotification(notificationArgs(json));
            }
            return;
        case 'hiddenFriendRequest':
            for (const json of copies) {
                fns.handleNotification(notificationArgs({ ...json, type: 'ignoredFriendRequest' }));
                // Still pending on VRChat's side: record when it arrived, as upstream's refresh does.
                fns.logPendingFriendRequestImport(json.senderUserId, json.senderUsername, json.created_at);
            }
            return;
        case 'notificationV2':
            for (const json of copies) {
                fns.handleNotificationV2(notificationArgs(json));
            }
            return;
        case 'groupInstances':
            // Only the server's own loop fetches these, and it has applied them already.
            return;
        default:
            throw new Error(`No apply for observed kind ${String(kind satisfies never)}`);
    }
}

/**
 * The real functions, from upstream's coordinators and the notification
 * store. Loaded once the server's stores exist: the store must be created on
 * the app's Pinia.
 */
export async function loadRestApplyFunctions(): Promise<RestApplyFunctions> {
    const [users, groups, relationships, notifications] = await Promise.all([
        import('../../../vrcx-patched/src/coordinators/userCoordinator.js'),
        import('../../../vrcx-patched/src/coordinators/groupCoordinator.js'),
        import('../../../vrcx-patched/src/coordinators/friendRelationshipCoordinator.js'),
        import('../../../vrcx-patched/src/stores/notification/index.js')
    ]);
    const notificationStore = notifications.useNotificationStore();
    return {
        applyUser: users.applyUser,
        applyCurrentUser: users.applyCurrentUser,
        applyPublicProfile: users.applyPublicProfile,
        applyGroup: groups.applyGroup,
        handleGroupList: groups.handleGroupList,
        handleNotification: (args) => notificationStore.handleNotification(args),
        handleNotificationV2: (args) => notificationStore.handleNotificationV2(args),
        logPendingFriendRequestImport: relationships.logPendingFriendRequestImport
    };
}
