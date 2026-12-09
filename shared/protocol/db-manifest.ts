/**
 * Every method of the server's `database` facade, classed by who may call it
 * and what its writes publish. Plain data and two pure rules, with no upstream
 * import, so the server, the client shims and the tests read one table.
 *
 * Classes:
 * - `read`: a client may call it. Classed by name, but each name is listed:
 * a pattern would admit a method upstream adds later without anyone deciding.
 * - `user`: a write a client makes on the user's behalf; run in one
 * transaction of its own over RPC.
 * - `event`: a row derived from VRChat's events, which only the server commits.
 * - `maintenance`: `VACUUM` and `PRAGMA optimize`, never inside a transaction.
 * - `server`: migrations, table fixes and raw transactions; never over RPC.
 * - `byArgument`: decided per call by {@link classifyDbCall}.
 *
 * `server/test/db-manifest.test.ts` fails on a facade method with no entry,
 * and on an entry for a method that no longer exists: a new upstream method
 * needs one line here before a client can call it.
 */
import type { ChangedType, RowSetType } from './messages.ts';

export type DbMethodClass = 'read' | 'user' | 'event' | 'maintenance' | 'server' | 'byArgument';

/**
 * Argument checks the server's `db` target runs before the call
 * (`server/src/http/rpc-db-policy.ts`): the methods whose arguments reach SQL
 * text, or did before the bound-parameter patch.
 */
export type DbArgumentCheck =
    | 'initUserTables'
    | 'getAllUserStats'
    | 'setFriendLogCurrentArray'
    | 'getAvatarHistory'
    | 'deleteGameLogInstance';

/** The local favourites table a `user` write changes, whose loader the server re-runs after a client's write. */
export type FavouritesTable = 'friend' | 'world' | 'avatar';

export type DbMethodEntry = {
    class: DbMethodClass;
    /** What a call a client may not make resolves to: `undefined`, or `[]` where the caller iterates the result. */
    empty?: 'undefined' | 'emptyArray';
    /** The pushed set the method's returned rows belong to. */
    set?: RowSetType;
    /** The set re-read after the method writes, for writes a row cannot carry. */
    changed?: ChangedType['set'];
    /** The method returns the row it inserted (or, for the bulk writer, an array of them). */
    returnsRow?: boolean;
    check?: DbArgumentCheck;
    favourites?: FavouritesTable;
};

/**
 * While false, the server still runs a client's `event` calls and the calls
 * the by-argument rules drop: refusing them before the client shim stops
 * sending them, and before the server learns of what clients fetch, would
 * break upstream's uncaught calls and delay rows to the server's own poll.
 */
export const DB_GATE_ENFORCED: boolean = false;

const READ: DbMethodEntry = Object.freeze({ class: 'read' });
const USER: DbMethodEntry = Object.freeze({ class: 'user' });
const SERVER: DbMethodEntry = Object.freeze({ class: 'server' });
const MAINTENANCE: DbMethodEntry = Object.freeze({ class: 'maintenance' });
const FRIEND_FAVOURITES: DbMethodEntry = Object.freeze({ class: 'user', favourites: 'friend' });
const WORLD_FAVOURITES: DbMethodEntry = Object.freeze({ class: 'user', favourites: 'world' });
const AVATAR_FAVOURITES: DbMethodEntry = Object.freeze({ class: 'user', favourites: 'avatar' });
const EVENT: DbMethodEntry = Object.freeze({ class: 'event', empty: 'undefined' });

/** Writers the desktop's game log reaches: `user` until the server ingests log lines, then `event`. */
function gameLogWriter(set: RowSetType): DbMethodEntry {
    return { class: 'user', empty: 'undefined', set, returnsRow: true };
}

function feedWriter(set: RowSetType): DbMethodEntry {
    return { class: 'event', empty: 'undefined', set, returnsRow: true };
}

export const DB_MANIFEST: Readonly<Record<string, DbMethodEntry>> = Object.freeze({
    // Reads
    getActivityBucketCacheV2: READ,
    getActivitySessionsV2: READ,
    getActivitySourceAfterV2: READ,
    getActivitySourceSliceV2: READ,
    getActivitySyncStateV2: READ,
    getAllAvatarTags: READ,
    getAllAvatarTimeSpent: READ,
    getAllDistinctTags: READ,
    getAllUserMemos: READ,
    getAllUserNotes: READ,
    getAllUserProfiles: READ,
    getAvatarCache: READ,
    getAvatarFavorites: READ,
    getAvatarMemoDB: READ,
    getAvatarTableSize: READ,
    getAvatarTags: READ,
    getAvatarTimeSpent: READ,
    getBioTableSize: READ,
    getCachedAvatarById: READ,
    getCachedWorldById: READ,
    getCurrentUserLocationAfterV2: READ,
    getCurrentUserLocationSliceV2: READ,
    getCurrentUserOnlineSessions: READ,
    getCurrentUserOnlineSessionsAfter: READ,
    getDateOfInstanceActivity: READ,
    getEventTableSize: READ,
    getExternalTableSize: READ,
    getFeedByInstanceId: READ,
    getFriendFavorites: READ,
    getFriendLogCurrent: READ,
    getFriendLogHistory: READ,
    getFriendLogHistoryForUserId: READ,
    getFriendLogHistoryTableSize: READ,
    getFriendPresenceAfterV2: READ,
    getFriendPresenceSliceV2: READ,
    getGameLogByLocation: READ,
    getGameLogInstancesTime: READ,
    getGameLogWorldNameByWorldId: READ,
    getGamelogDatabase: READ,
    getGpsTableSize: READ,
    getGroupJoinCount: READ,
    getHotWorldFriendDetail: READ,
    getHotWorlds: READ,
    getInstanceActivity: READ,
    getInstanceJoinHistory: READ,
    getJoinCount: READ,
    getJoinLeaveTableSize: READ,
    getLastDateGameLogDatabase: READ,
    getLastGroupVisit: READ,
    getLastSeen: READ,
    getLastVisit: READ,
    getLatestLocationForUsers: READ,
    getLatestOnlineOfflineForUsers: READ,
    getLocationTableSize: READ,
    getMaxFriendLogNumber: READ,
    getModeration: READ,
    getMutualCountForAllUsers: READ,
    getMutualGraphMeta: READ,
    getMutualGraphSnapshot: READ,
    getMyTopWorlds: READ,
    getNotificationDeliveries: READ,
    getNotificationTableSize: READ,
    getNotifications: READ,
    getNotificationsV2: READ,
    getOnlineOfflineTableSize: READ,
    getPlayerDetailFromInstance: READ,
    getPlayersFromInstance: READ,
    getPortalSpawnTableSize: READ,
    getPreviousDisplayNamesByUserId: READ,
    getPreviousInstancesByGroupId: READ,
    getPreviousInstancesByUserId: READ,
    getPreviousInstancesByWorldId: READ,
    getPrintFavorites: READ,
    getResourceLoadTableSize: READ,
    getSeenAvatarsByOwner: READ,
    getSessionsEventsForSegments: READ,
    getSessionsLocationSegments: READ,
    getSessionsLocationSegmentsByAnchor: READ,
    getStatusTableSize: READ,
    getTimeSpent: READ,
    getTimeSpentInWorld: READ,
    getUserIdFromDisplayName: READ,
    getUserMemo: READ,
    getUserProfile: READ,
    getUserStats: READ,
    getVideoPlayTableSize: READ,
    getVisitCount: READ,
    getWorldCache: READ,
    getWorldFavorites: READ,
    getWorldMemo: READ,
    hasNotification: READ,
    lookupFeedDatabase: READ,
    lookupGameLogDatabase: READ,
    lookupNotificationDatabase: READ,
    searchFeedDatabase: READ,
    searchGameLogDatabase: READ,
    getAllUserStats: { class: 'read', check: 'getAllUserStats' },
    getAvatarHistory: { class: 'read', check: 'getAvatarHistory' },

    // Feed rows derived from VRChat's events
    addGPSToDatabase: feedWriter('feed.gps'),
    addStatusToDatabase: feedWriter('feed.status'),
    addBioToDatabase: feedWriter('feed.bio'),
    addAvatarToDatabase: feedWriter('feed.avatar'),
    addOnlineOfflineToDatabase: feedWriter('feed.onlineOffline'),

    // Other derived writes; the profile is the baseline the bio row is derived from
    addNotificationV2ToDatabase: EVENT,
    setFriendLogCurrent: EVENT,
    setFriendLogCurrentArray: { class: 'event', empty: 'undefined', check: 'setFriendLogCurrentArray' },
    deleteFriendLogCurrent: EVENT,
    addAvatarToHistory: EVENT,
    setUserProfile: EVENT,
    deleteUserProfile: EVENT,

    // The game log and what a desktop computes from it
    addGamelogLocationToDatabase: gameLogWriter('gamelog.location'),
    addGamelogJoinLeaveToDatabase: gameLogWriter('gamelog.joinLeave'),
    addGamelogJoinLeaveBulk: { class: 'user', empty: 'emptyArray', set: 'gamelog.joinLeave', returnsRow: true },
    addGamelogPortalSpawnToDatabase: gameLogWriter('gamelog.portalSpawn'),
    addGamelogVideoPlayToDatabase: gameLogWriter('gamelog.videoPlay'),
    addGamelogResourceLoadToDatabase: gameLogWriter('gamelog.resourceLoad'),
    addGamelogEventToDatabase: gameLogWriter('gamelog.event'),
    addGamelogExternalToDatabase: gameLogWriter('gamelog.external'),
    updateGamelogLocationTimeToDatabase: { class: 'user', empty: 'undefined', changed: 'gamelog' },
    updateGamelogVideoPlayName: { class: 'user', empty: 'undefined', changed: 'gamelog' },
    addAvatarTimeSpent: { class: 'user', empty: 'undefined' },
    recordNotificationDelivery: { class: 'user', empty: 'undefined' },

    // Decided per call
    addFriendLogHistory: { class: 'byArgument', empty: 'undefined', changed: 'friendLog' },
    addNotificationToDatabase: { class: 'byArgument', empty: 'undefined' },

    // Memos
    setUserMemo: USER,
    deleteUserMemo: USER,
    setWorldMemo: USER,
    deleteWorldMemo: USER,
    setAvatarMemo: USER,
    deleteAvatarMemo: USER,
    // Favourites
    addAvatarToFavorites: AVATAR_FAVOURITES,
    addWorldToFavorites: WORLD_FAVOURITES,
    addPrintToFavorites: USER,
    removeAvatarFromFavorites: AVATAR_FAVOURITES,
    removeWorldFromFavorites: WORLD_FAVOURITES,
    removePrintFromFavorites: USER,
    addFriendToLocalFavorites: FRIEND_FAVOURITES,
    removeFriendFromLocalFavorites: FRIEND_FAVOURITES,
    deleteAvatarFavoriteGroup: AVATAR_FAVOURITES,
    deleteWorldFavoriteGroup: WORLD_FAVOURITES,
    deleteFriendFavoriteGroup: FRIEND_FAVOURITES,
    renameAvatarFavoriteGroup: AVATAR_FAVOURITES,
    renameWorldFavoriteGroup: WORLD_FAVOURITES,
    renameFriendFavoriteGroup: FRIEND_FAVOURITES,
    // Avatar tags
    addAvatarTag: USER,
    removeAvatarTag: USER,
    removeAllAvatarTags: USER,
    updateAvatarTagColor: USER,
    // Notifications, by id: repeating one changes nothing
    deleteNotification: USER,
    deleteNotificationV2: USER,
    seenNotificationV2: USER,
    expireNotificationV2: USER,
    updateNotificationExpired: USER,
    // Caches and notes, by id
    addAvatarToCache: USER,
    removeAvatarFromCache: USER,
    addWorldToCache: USER,
    removeWorldFromCache: USER,
    addUserNote: USER,
    deleteUserNote: USER,
    setModeration: USER,
    deleteModeration: USER,
    // Deletes
    deleteFriendLogHistory: USER,
    deleteGameLogEntry: USER,
    deleteGameLogEvent: USER,
    deleteGameLogExternal: USER,
    deleteGameLogInstance: { class: 'user', check: 'deleteGameLogInstance' },
    deleteGameLogInstanceByInstanceId: USER,
    deleteGameLogResourceLoad: USER,
    deleteGameLogVideoPlay: USER,
    clearAvatarHistory: USER,
    purgeAvatarFeedData: USER,
    // Derived caches a client builds on demand and writes back
    appendActivitySessionsV2: USER,
    replaceActivitySessionsV2: USER,
    upsertActivityBucketCacheV2: USER,
    upsertActivitySyncStateV2: USER,
    bulkUpsertMutualGraphMeta: USER,
    upsertMutualGraphMeta: USER,
    saveMutualGraphSnapshot: USER,
    updateMutualsForFriend: USER,
    // The legacy friend-log import: only a desktop's VRCX.json holds that data
    addFriendLogHistoryArray: USER,
    // Set-up a client runs at sign-in
    initTables: USER,
    initUserTables: { class: 'user', check: 'initUserTables' },
    // Limits, clamped by the server
    setMaxTableSize: USER,
    setSearchTableSize: USER,

    vacuum: MAINTENANCE,
    optimize: MAINTENANCE,

    // Raw transactions, migrations and one-off table fixes
    begin: SERVER,
    commit: SERVER,
    upgradeDatabaseVersion: SERVER,
    addFriendLogFriendNumber: SERVER,
    addPerformanceIndexes: SERVER,
    addFeedBioLinks: SERVER,
    updateTableForAvatarHistory: SERVER,
    updateTableForGroupNames: SERVER,
    cleanLegendFromFriendLog: SERVER,
    fixBrokenGameLogDisplayNames: SERVER,
    fixBrokenGroupChange: SERVER,
    fixBrokenGroupInvites: SERVER,
    fixBrokenLeaveEntries: SERVER,
    fixBrokenNotifications: SERVER,
    fixCancelFriendRequestTypo: SERVER,
    fixGameLogTraveling: SERVER,
    fixNegativeGPS: SERVER,
    getBrokenLeaveEntries: SERVER,
    getBrokenGameLogDisplayNames: SERVER
});

/**
 * `addFriendLogHistory` by entry type. The table has no unique key, so a row
 * every process derives from the same event (a new friend, a name change)
 * must come from the server alone, while a row one client's click creates
 * is that client's to write.
 */
export const FRIEND_LOG_TYPES_DERIVED: readonly string[] = ['Friend', 'Unfriend', 'DisplayName', 'TrustLevel'];
export const FRIEND_LOG_TYPES_FROM_CLIENT: readonly string[] = [
    'FriendRequest',
    'CancelFriendRequest',
    'PendingFriendRequestDeclined',
    'PendingFriendRequestImport'
];

/** A method's entry; never one of `Object.prototype`'s names. */
export function dbManifestEntry(method: string): DbMethodEntry | undefined {
    return Object.hasOwn(DB_MANIFEST, method) ? DB_MANIFEST[method] : undefined;
}

export type DbCallDecision = 'call' | 'drop' | 'refuse';

function typeOf(value: unknown): unknown {
    return value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined;
}

/**
 * What the `db` target does with a client's call: run it, answer it with the
 * method's empty value without running it, or refuse it.
 *
 * @param options.enforced Defaults to {@link DB_GATE_ENFORCED}; while false, `event` calls and drops run.
 */
export function classifyDbCall(
    method: string,
    args: readonly unknown[],
    { enforced = DB_GATE_ENFORCED }: { enforced?: boolean } = {}
): DbCallDecision {
    const entry = dbManifestEntry(method);
    switch (entry?.class) {
        case 'read':
        case 'user':
        case 'maintenance':
            return 'call';
        case 'event':
            return enforced ? 'refuse' : 'call';
        case 'byArgument': {
            // An unknown friend-log type is refused even now: upstream never sends one.
            const decision = byArgument(method, args);
            return decision === 'drop' && !enforced ? 'call' : decision;
        }
        default:
            return 'refuse';
    }
}

function byArgument(method: string, args: readonly unknown[]): DbCallDecision {
    const type = typeOf(args[0]);
    if (method === 'addFriendLogHistory') {
        if (typeof type === 'string' && FRIEND_LOG_TYPES_DERIVED.includes(type)) {
            return 'drop';
        }
        return typeof type === 'string' && FRIEND_LOG_TYPES_FROM_CLIENT.includes(type) ? 'call' : 'refuse';
    }
    if (method === 'addNotificationToDatabase') {
        // A group change carries a random id, so every process that sees it would write its own copy.
        return type === 'groupChange' ? 'drop' : 'call';
    }
    return 'refuse';
}

/** The value a dropped call resolves to. */
export function emptyDbValue(method: string): undefined | [] {
    return dbManifestEntry(method)?.empty === 'emptyArray' ? [] : undefined;
}
