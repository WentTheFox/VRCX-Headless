/**
 * The `database` facade methods a client's write may run in one transaction
 * of its own, so its statements are stored together or not at all.
 * Provisional: once every facade method is classed by who may write it, that
 * classification replaces this list.
 *
 * Real method names, never patterns: a pattern would admit a method upstream
 * adds later without anyone deciding. `server/test/db/user-writes.test.ts`
 * fails on a facade method that no list here, nor the read prefixes, nor the
 * server-only methods, accounts for.
 *
 * The RPC dispatcher runs each of these in one transaction
 * (`Gateway.runInTransaction`) when the writer worker owns the connection.
 */
import { DB_READ_PREFIXES } from '../../../shared/protocol/access.ts';
import { FEED_DEDUP_METHODS } from '../feed-dedup.ts';

/** Writes a client makes on a user's behalf. */
export const PROVISIONAL_USER_WRITES: ReadonlySet<string> = new Set([
    // Memos
    'setUserMemo',
    'deleteUserMemo',
    'setWorldMemo',
    'deleteWorldMemo',
    'setAvatarMemo',
    'deleteAvatarMemo',
    // Favourites
    'addAvatarToFavorites',
    'addWorldToFavorites',
    'addPrintToFavorites',
    'removeAvatarFromFavorites',
    'removeWorldFromFavorites',
    'removePrintFromFavorites',
    'addFriendToLocalFavorites',
    'removeFriendFromLocalFavorites',
    'deleteAvatarFavoriteGroup',
    'deleteWorldFavoriteGroup',
    'deleteFriendFavoriteGroup',
    'renameAvatarFavoriteGroup',
    'renameWorldFavoriteGroup',
    'renameFriendFavoriteGroup',
    // Avatar tags
    'addAvatarTag',
    'removeAvatarTag',
    'removeAllAvatarTags',
    'updateAvatarTagColor',
    // Notifications, by id
    'deleteNotification',
    'deleteNotificationV2',
    'seenNotificationV2',
    'expireNotificationV2',
    'updateNotificationExpired',
    // Caches and notes, by id
    'addAvatarToCache',
    'removeAvatarFromCache',
    'addWorldToCache',
    'removeWorldFromCache',
    'addUserNote',
    'deleteUserNote',
    'setModeration',
    'deleteModeration',
    // Deletes
    'deleteFriendLogHistory',
    'deleteGameLogEntry',
    'deleteGameLogEvent',
    'deleteGameLogExternal',
    'deleteGameLogInstance',
    'deleteGameLogInstanceByInstanceId',
    'deleteGameLogResourceLoad',
    'deleteGameLogVideoPlay',
    'clearAvatarHistory',
    'purgeAvatarFeedData',
    // Derived caches a client builds
    'appendActivitySessionsV2',
    'replaceActivitySessionsV2',
    'upsertActivityBucketCacheV2',
    'upsertActivitySyncStateV2',
    'bulkUpsertMutualGraphMeta',
    'upsertMutualGraphMeta',
    'saveMutualGraphSnapshot',
    'updateMutualsForFriend',
    // The legacy friend-log import
    'addFriendLogHistoryArray',
    // Set-up a client runs at sign-in
    'initTables',
    'initUserTables',
    // Limits
    'setMaxTableSize',
    'setSearchTableSize',
    // The game log a desktop writes: a user's write until the desktop sends it as events
    'addGamelogLocationToDatabase',
    'addGamelogJoinLeaveToDatabase',
    'addGamelogJoinLeaveBulk',
    'addGamelogPortalSpawnToDatabase',
    'addGamelogVideoPlayToDatabase',
    'addGamelogResourceLoadToDatabase',
    'addGamelogEventToDatabase',
    'addGamelogExternalToDatabase',
    'updateGamelogLocationTimeToDatabase',
    'updateGamelogVideoPlayName',
    'addAvatarTimeSpent',
    'recordNotificationDelivery'
]);

/**
 * Never run in a transaction of their own: SQLite refuses `VACUUM` inside one,
 * and `feed-dedup` hands one caller's in-flight write to another caller, who
 * would be told of a row a rolled-back transaction never stored.
 */
export const NEVER_WRAPPED: ReadonlySet<string> = new Set(['vacuum', 'optimize', ...FEED_DEDUP_METHODS]);

/**
 * Writes the server derives from VRChat's events in every process. Not a
 * user's write, so not wrapped (and the five feed writers among them are
 * `feed-dedup`'s, {@link NEVER_WRAPPED}).
 */
export const NOT_WRAPPED_EVENT: ReadonlySet<string> = new Set([
    'addNotificationV2ToDatabase',
    'setFriendLogCurrent',
    'setFriendLogCurrentArray',
    'deleteFriendLogCurrent',
    'addAvatarToHistory',
    'setUserProfile',
    'deleteUserProfile'
]);

/** Prefixes of the methods that only read; shared, so the client's link classes calls the same way. */
export const READ_PREFIXES: readonly string[] = DB_READ_PREFIXES;

/** Whether a client's call of `method` is a write to run in one transaction of its own. */
export function isWrappedUserWrite(method: string): boolean {
    return PROVISIONAL_USER_WRITES.has(method) && !NEVER_WRAPPED.has(method);
}
