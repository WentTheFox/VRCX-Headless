# Appendix A. Database method classes

Part of the [single-owner sync spec](README.md). Classes are defined in [05](05-commit-gate.md) §1. The facade in `src/services/database` has about 200 methods. This is the starting classification. Once the manifest exists, its test is the authority and this page is history.

## 1. Classes

| Class | Methods |
|---|---|
| `event`, row pushed | `addGPSToDatabase`, `addStatusToDatabase`, `addBioToDatabase`, `addAvatarToDatabase`, `addOnlineOfflineToDatabase` |
| `event`, no row | `addNotificationV2ToDatabase`, `addFriendLogHistoryArray`, `setFriendLogCurrent`, `setFriendLogCurrentArray`, `deleteFriendLogCurrent`, `addAvatarToHistory` |
| `event` from phase 4, `user` before | `addGamelogLocationToDatabase`, `addGamelogJoinLeaveToDatabase`, `addGamelogJoinLeaveBulk` (empty value `[]`), `addGamelogPortalSpawnToDatabase`, `addGamelogVideoPlayToDatabase`, `addGamelogResourceLoadToDatabase`, `addGamelogEventToDatabase` (§3), `addGamelogExternalToDatabase`, `updateGamelogLocationTimeToDatabase`, `updateGamelogVideoPlayName`, `addAvatarTimeSpent`, `recordNotificationDelivery`, `addNotificationToDatabase` |
| by argument | `addFriendLogHistory` (§2) |
| `user` | memos: `setUserMemo`, `deleteUserMemo`, `setWorldMemo`, `deleteWorldMemo`, `setAvatarMemo`, `deleteAvatarMemo` |
| | favourites: the `add…ToFavorites`, `remove…FromFavorites`, `add…ToLocalFavorites`, `remove…FromLocalFavorites`, `delete…FavoriteGroup` and `rename…FavoriteGroup` methods |
| | avatar tags: `addAvatarTag`, `removeAvatarTag`, `removeAllAvatarTags`, `updateAvatarTagColor` |
| | notifications, by id: `deleteNotification`, `deleteNotificationV2`, `seenNotificationV2`, `expireNotificationV2`, `updateNotificationExpired` |
| | caches and notes, by id: `addAvatarToCache`, `removeAvatarFromCache`, `addWorldToCache`, `removeWorldFromCache`, `addUserNote`, `deleteUserNote`, `setUserProfile`, `deleteUserProfile`, `setModeration`, `deleteModeration` |
| | deletes: `deleteFriendLogHistory`, the `deleteGameLog…` methods, `clearAvatarHistory`, `purgeAvatarFeedData` |
| | derived caches a client builds: `appendActivitySessionsV2`, `replaceActivitySessionsV2`, `upsertActivityBucketCacheV2`, `upsertActivitySyncStateV2`, `bulkUpsertMutualGraphMeta`, `upsertMutualGraphMeta`, `saveMutualGraphSnapshot`, `updateMutualsForFriend` |
| | set-up a client runs at sign-in: `initTables`, `initUserTables` (§4) |
| | limits: `setMaxTableSize`, `setSearchTableSize`, with the argument clamped (§5) |
| `maintenance` | `vacuum`, `optimize` |
| `server` | `upgradeDatabaseVersion`, `begin`, `commit`, the table changes (`addFriendLogFriendNumber`, `addPerformanceIndexes`, `addFeedBioLinks`, `updateTableForAvatarHistory`, `updateTableForGroupNames`), the table fixes (`cleanLegendFromFriendLog` and every `fix…` method) |
| `read` | every method whose name starts with `get`, `lookup`, `search` or `has`. The size argument of `lookupFeedDatabase`, `searchFeedDatabase`, `lookupGameLogDatabase` and `searchGameLogDatabase` is clamped (§5). |

## 2. `addFriendLogHistory`, by entry type

The table has no unique key (`src/services/database/index.js:132`), and the method has two kinds of caller. The manifest decides by `entry.type`, and the client shim applies the same rule.

| Entry type | Who creates it | From a client |
|---|---|---|
| `Friend`, `Unfriend`, `DisplayName`, `TrustLevel` | derived from events in every process (`src/coordinators/friendRelationshipCoordinator.js:219`, `:277`, `:317`, `:445`) | dropped; the server's own derivation is the row |
| `FriendRequest`, `CancelFriendRequest`, `PendingFriendRequestDeclined` (the last fork-added) | a click in one client (`src/components/dialogs/UserDialog/useUserDialogCommands.js:97-141`) | written |
| `PendingFriendRequestImport` (fork-added) | the server when it fetches notifications (`src/stores/notification/index.js:891`), and a client when a profile is opened (`src/coordinators/userCoordinator.js:491`) | written, unless the row exists. The server applies the fork's existing rule (`friendRelationshipCoordinator.js:122-134`): the same user and `created_at`, or the user's latest entry is already of this type. |

A test collects the type strings passed to `addFriendLogHistory` in `src/**` and fails on one this table does not list.

## 3. `addGamelogEventToDatabase` on a desktop

From phase 4 the desktop's shim does not drop this call. It forwards it as a synthetic `event` line on the device channel ([06](06-device-channel.md) §6), because the crash-relaunch row can only be computed on the device.

## 4. `initTables` and `initUserTables`

Upstream calls these at every sign-in, in every process. Over RPC they run on the server, create tables that do not exist and set the account's table prefix in the server's data layer. Repeating them changes nothing for the one account the fork supports. They stay callable so that a client signing in still works when the server has not signed in itself.

## 5. Size limits

`setMaxTableSize` and `setSearchTableSize` set a value in the server's data layer that every later lookup uses (`src/services/database/index.js:53-58`). The lookups also take a size argument that defaults to it (`src/services/database/feed.js:399`, `src/services/database/gameLog.js:712`). Both are clamped to a server-side maximum. This bounds the reply size behind the audit's largest stall.

## 6. Points to settle when the manifest is written

- **`begin` and `commit` have no caller in `src/**`.** They are `server` so that a client cannot hold a transaction open across two requests.
- **`addAvatarTimeSpent` is additive.** It must have one caller process, which the `event` class gives it from phase 4 ([03](03-guarantees.md) §6).
- **Derived caches.** The activity and mutual-graph caches are built by a client on demand and written back. They stay `user`. Moving the build to the server is a possible later step and is out of scope.
- **`addGamelogExternalToDatabase`, `setModeration`, `deleteModeration`** are reached only from an IPC path that is compiled out of the Electron build. Their class matters only if upstream starts calling them elsewhere.
