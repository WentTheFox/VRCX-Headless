# 05. Commit gate

Part of the [single-owner sync spec](README.md). This document specifies how client writes of derived rows are stopped, how committed rows reach clients, how the server learns what clients fetch, and how automatic actions and settings move to the server.

A _commit_ here is what the [README](README.md) defines: a database row derived from an event, or a VRChat request that changes something (not a `GET`) that nobody clicked for. Automatic `GET`s may still run in several processes (§7.1).

The work is phase 3 of [10](10-delivery-plan.md) §2, which needs task 0.1 (RPC access control, [13](13-access-control.md)) and 0.2 (the VRChat-host rule). Tasks: 3.1 the manifest and the config keys only the server writes (§1); 3.2 the gate and the row router (§2, §3, §4); 3.3 REST observation (§5); 3.4 notifications, automatic actions, notices and the temporary auto-accept list (§7); 3.5 settings (§8); 3.6 deletions (§9). Three parts come earlier, in phase 2: the relay policy (§6) is task 2.5; the table reload (§3.5) with its drift test, and the `resync-alert-mute` hook with the alert-sink scan (§5.4), are task 2.6, which the resync needs first. The bound-parameter patch and the `db` argument checks (§1) are task 0.1a, in phase 0.

**Order inside phase 3.** The task numbers are not the merge order. The server learns of a bio or group change that a client found only through REST observation, so the gate's client half (the refusal of `event` calls, the by-argument drops and the manifest-driven shim) switches on only once 3.3 is in. Switched on earlier, S38 and S39 regress: the change is recorded only at the server's next own poll. The refusal and the shim ship in the same release (§1, §2), and the gate's server half (§3.1) can merge before them, because a client ignores `row` and `changed` until its shim and router are in.

```mermaid
sequenceDiagram
    participant V as VRChat
    participant S as Server
    participant W as Web client
    participant D as Desktop client
    V->>S: pipeline frame, friend changed world
    S-->>W: vrc
    S-->>D: vrc
    S->>S: diff, then INSERT feed_gps. The only write.
    S-->>W: row
    S-->>D: row
    W->>W: diff raises the alert. addGPSToDatabase returns nothing.
    W->>W: row router calls addFeedEntry
    D->>D: same as the web client
```

## 1. Database manifest

A fork-owned table gives every method of the `database` facade one class. Task 3.1.

| Class         | A client may call it over RPC | On the server                                                                                                                         |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `read`        | yes                           | runs; a size argument can be clamped                                                                                                  |
| `user`        | yes                           | runs; a returned row is published as `row`, once committed, where the method has a set (§3.1), other writes as `changed` where listed |
| `event`       | no                            | runs; a returned row is published as `row` once committed, other writes as `changed` where listed                                     |
| `maintenance` | yes                           | runs off the event loop, never inside a transaction ([07](07-database-worker.md) §3.3)                                                |
| `server`      | no                            | runs: migrations and table set-up                                                                                                     |

The starting classification is in [appendix A](appendix-a-database-methods.md).

**Enforcement.**

- The RPC `db` target accepts only names in the manifest and refuses `event` and `server` methods from a client. A by-argument method is accepted or dropped by its rule. The refusal of `event` methods ships in the same release as the client shim that stops sending them (§2), never before: upstream calls some of them without a `catch` (for example `database.addNotificationToDatabase(ref)` at `src/stores/notification/index.js:233`), so a refusal that reached a client still sending them would become an unhandled rejection. A desktop of an older MINOR is refused at connect by phase 2's version check, so no old client meets the refusal; a call that does reach it fails loudly. The manifest is the `db` target's method allow-list in the access-control module, and the other RPC targets have their own allow-lists there ([13](13-access-control.md) §4.4.1).

The `server` class already exists. `server/src/rpc-db-policy.ts` (a1943524) refuses `begin`, `commit` and every method of upstream's `tableAlter.js` and `tableFixes.js`, read from those modules so a new migration is covered without a change, and clamps the size arguments (appendix A §5). Every other method is still callable. The manifest replaces its deny-list with an allow-list in the same module.

- A test compares the manifest with the facade's method list, read from the facade as `openDatabase` leaves it, so the methods the fork adds are included (for example `getSeenAvatarsByOwner`, `server/src/seen-avatars.ts:233`, which appendix A does not list). A method upstream or the fork adds is unclassified, and the test fails until someone classifies it.
- **Arguments never reach SQL text.** Some facade methods build SQL from their arguments rather than binding them, so a client could choose the SQL. Task 0.1a fixes this in two layers, and the manifest keeps both as part of each method's entry ([appendix A](appendix-a-database-methods.md) §4, §8; [13](13-access-control.md) §1.1, §4.4). The risk is low, defence in depth: every RPC caller is authenticated and is the account's owner, so it matters only if something runs script in a client ([13](13-access-control.md) §1, the threat model).
  - **Bound parameters.** A new upstream patch, `patches/security/parameterise-user-queries.patch` (a new topic folder, [10](10-delivery-plan.md) §6.1), rewrites the value sites with bound parameters: `getAvatarHistory(currentUserId, limit)` (`src/services/database/avatarFavorites.js:75-94`, interpolated at `:92`) binds `@currentUserId` and `@limit`; `setFriendLogCurrentArray` (`src/services/database/friendLogCurrent.js:32-52`) binds every column of its multi-row `VALUES` with numbered placeholders (`@u0`, `@d0`, `@t0`, `@n0`, …) in place of its hand-made `''` escaping and the unquoted `friendNumber` (`:47`); `getAllUserStats(userIds, displayNames)` (`src/services/database/gameLog.js:477-497`) binds one `@id…` and `@name…` per element of its `IN` lists; `deleteGameLogInstance` (`gameLog.js:1597`) binds one `@e…` per event id; `lookupNotificationDatabase` (`src/services/database/notifications.js:68`) binds `@maxEntries`. The patch is offered upstream as a plain security fix, and drops at the sync after upstream takes it.
  - **The table prefix** cannot be bound, because SQLite binds values, not identifiers. `initUserTables(userId)` sets the prefix of the server's own data layer from its argument, stripping only `-` and `_` (`src/services/database/index.js:61-67`), and every user-table query interpolates that prefix. Over RPC it runs only when the argument is a well-formed user id (`usr_` and a UUID, or VRChat's legacy 10-character id) and is an id the server confirms: its signed-in user's, or the id its own call to VRChat's `auth/user` returns for its cookie jar, so a client switching the server to another saved account still works. Otherwise it does nothing and replies ok, so a client's sign-in flow (`src/stores/auth.js:870`) carries on.
  - **RPC type checks** stay as a second layer, in `rpc-db-policy.ts`: every id given to `getAllUserStats` must be a user id, each `friendNumber` given to `setFriendLogCurrentArray` an integer, every event id given to `deleteGameLogInstance` an integer, and `getAvatarHistory`'s `currentUserId` a user id; otherwise the call is refused. `getAvatarHistory`'s `limit` is clamped like the other size arguments, not refused (its one caller passes only the id, `src/coordinators/avatarCoordinator.js:181`). They give a clear error and still hold if a sync drops the patch. From phase 3 `setFriendLogCurrentArray` is `event`, and a client cannot call it at all.
  - **The scan.** A contract test parses `src/services/database/*.js` and lists every template interpolation `${…}` in a SQL string. No method argument may reach SQL text except through the table prefix; every other interpolation must be in a reviewed table, by class: a constant, a `dbVars` value, a value the method escapes itself (upstream's existing code in `notifications.js`, `friendLogHistory.js`, `gameLog.js:737` and `mutualGraph.js`), or a template that only builds a bound parameter's name (`activityV2.js:350-356`). A value the method escapes itself is allowed only for an argument that cannot come from a client unchecked; otherwise it is parameterised too. A `const` template whose every read is a bound parameter's value is skipped. Any new `${argument}` upstream adds fails the test, and it fails closed if it finds no interpolations at all, because `dbVars.userPrefix` alone gives hundreds. Scenario S42 ([09](09-tests.md) §2) runs the attacks: `initUserTables` with another account's id and with SQL, `getAllUserStats` with an id that is not a user id, and `getAvatarHistory` with SQL in either argument.

This gives up one convenience: a new upstream method no longer works over RPC automatically. One line per new method buys a guarantee that nothing is written by the wrong process.

**Classifying a method with two kinds of caller.** Some writes are reached both from an event and from a click (for example marking a notification seen). The rule:

- If the write is keyed by an id and repeating it changes nothing (`UPDATE … WHERE id`, `DELETE … WHERE id`), the class is `user`. The server's own event path and a client's click can both run it.
- If the write inserts a row with no unique key, or with a key a second caller cannot match, one class cannot fit both callers, and the manifest decides by argument. There are two such methods. `addFriendLogHistory` is decided by entry type (appendix A §2). `addNotificationToDatabase` is decided by notification type from phase 3 (§1.2).
- If the write is the baseline a derivation compares against, only the process that commits the derived row may move it, so the class is `event` even though the write is keyed (§1.1).

**Writers a log line can reach change class in phase 4.** Until the server ingests log lines ([06](06-device-channel.md)), the desktop is the only process that can compute those rows. In phase 3 the game-log writers, `addAvatarTimeSpent`, `recordNotificationDelivery` (fork-added) and every `addNotificationToDatabase` call other than a `groupChange` one are `user` (`src/stores/notification/gameLogNotifications.js:54-63`, `:82`, a fork overlay module). Release 4B makes them `event` in the same release that turns server ingestion on. While they are `user`, the rows the game-log writers return are still pushed to every client (§3.1), and the writing client's router skips its own (§3.3).

### 1.1 Profile baseline: `setUserProfile` and `deleteUserProfile`

The bio feed row is derived by comparing a fetched profile with the stored one. `applyUserProfileUpdate` reads the stored profile, writes a `Bio` row if the bio or its links changed, and then stores the new profile as the next baseline (`src/coordinators/userCoordinator.js:115-141`; the baseline writes are `:118` and `:140`).

If a client may write the baseline but not the row, a client that opens a changed profile drops the `Bio` row (an `event`) and still moves the baseline. The server then compares against the new baseline, sees no change, and the bio change is never recorded.

So `setUserProfile` and `deleteUserProfile` are `event`. Only the committer moves the baseline. The server learns of the fetched profile through REST observation (`publicProfile`, §5.2), runs the same derivation, and commits the row and the baseline together. `deleteUserProfile` has no caller in `src/**` today; it is classed with its twin so that a future caller cannot move the baseline from a client. Scenario S38 ([09](09-tests.md)) checks that a bio change opened in a client is recorded once. Because the baseline moves on the server before any client compares, clients raise the Bio alert from the pushed row, not from their own comparison (§3.2).

### 1.2 `groupChange` notifications

`groupChange` builds a notification with a random id (`Math.random().toString(36)`) whenever `applyGroup` sees a name, owner or role change in one of the user's groups, and passes it to `handleNotification`, which writes it (`src/coordinators/groupCoordinator.js:184-212`; called from `:74`, `:230`, `:249`, `:260`, `:750`; written at `src/stores/notification/index.js:233`). Every process that applies the same group response writes its own copy, and the random id defeats `INSERT OR IGNORE`.

From phase 3 the manifest classes `addNotificationToDatabase` by argument:

- a `groupChange` notification from a client is dropped, and the shim returns its empty value. The server's own derivation is the row: it sees the same group responses, from its own polling and from REST observation (`group` and `groupList`, §5.2);
- any other type is `user` until release 4B and `event` from then.

The live baseline the derivation compares against is the in-memory `groupStore.cachedGroups`, which `applyGroup` compares a response with and then updates (`src/coordinators/groupCoordinator.js:53`, the comparison at `:65-86`). Its saved copy, `VRCX_currentUserGroups_<userId>`, is read only at sign-in, when `loadCurrentUserGroups` seeds `cachedGroups` from it (`:781-801`), and `saveCurrentUserGroups` writes it after each change (`:774`). The saved copy is a config key only the server writes (§1.3), so a client cannot move the baseline the server starts from at its next sign-in. A client's own `cachedGroups` never reaches the server.

`server/src/feed-dedup.ts` guards `groupChange` today (`:125-137`). That guard is deleted only with this rule in place (task 3.1), not before (§9). Scenario S39 checks that a group change discovered by a client gives one `groupChange` row, from the server.

### 1.3 Config keys only the server writes

Some config keys mark one-shot initialisation or hold a derivation's baseline. If a client could write them, a client that signs in first could mark work done that the server never did. From task 3.1 the `config` target ignores a client's write to these keys: the call succeeds, nothing is stored, nothing is published, and the debug log says so. Clients still read them.

| Key                               | Written by                                                                                                                                   | Why only the server                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `friendLogInit_<userId>`          | `initFriendLog` and `migrateFriendLog` (`src/stores/friend.js:893`, `:907`); read at `src/coordinators/friendSyncCoordinator.js:110`         | Set once the friend-log baseline (`friend_log_current`) is built. A client that ran `initFriendLog` first would mark the server's done.        |
| `VRCX_lastStoreTime_<userId>`     | `tryApplyFriendOrder` (`src/stores/friend.js:995`)                                                                                           | Marks the friend order applied (`'-5'`). A client's write would stop the server numbering friends.                                             |
| `VRCX_currentUserGroups_<userId>` | `saveCurrentUserGroups` (`src/coordinators/groupCoordinator.js:774`)                                                                         | The `groupChange` baseline (§1.2). Already not relayed to other clients (`server/src/config-sync.ts:25`).                                      |
| `VRCX_friendNumber_<userId>`      | `tryApplyFriendOrder` and the new-friend path (`src/stores/friend.js:994`, `:1080`; `src/coordinators/friendRelationshipCoordinator.js:211`) | The friend-order counter, written beside the `event` friend-log writes. A stale client's own increment could give two friends the same number. |

Keys are matched lowercased, as they are stored (`src/services/config.js:6-8`). These keys are readable. The keys a client may neither read nor write (session and TOTP secrets, API keys, `savedCredentials`) are a separate list in [13](13-access-control.md).

The server initialises an account before it accepts clients for it: the hub answers a client's connect for an account only after the server's own sign-in flow has run `initFriendLog` or `getFriendLog`, and `tryApplyFriendOrder`, for that account ([04](04-sync-channel.md) §4). Until then a connect is told to retry.

**The legacy friend-log migration.** `migrateFriendLog` (`src/stores/friend.js:901-908`) moves a pre-July-2021 friend log from `VRCXStorage` into the database with `addFriendLogHistoryArray`. That data exists only in the desktop's `VRCX.json`; the server's `VRCXStorage` is an empty stand-in, so the server can never run the migration. `addFriendLogHistoryArray` has one caller in `src/**`, this migration, and none in the fork. It is therefore `user`, not `event`: the one process holding the data writes it. Classing it by argument was considered and rejected: the legacy entries have the same shape as any friend-log entry, so the argument cannot tell a migration from a derivation. A test pins the single caller; a second caller fails it and forces a decision. The migration's own `friendLogInit_` write is ignored under the rule above, which is harmless because the server has set the key before the client connected. Appendix A records the class.

### 1.4 Before the manifest

Phase 1 (task 1.4) runs each client `user` write in one transaction after spike SP7, before the manifest exists. It uses the `user` rows of [appendix A](appendix-a-database-methods.md) §1 as a provisional allow-list, with the exceptions appendix A §7.1 gives: the `maintenance` methods are never wrapped, and the methods `feed-dedup` wraps are not wrapped until task 3.6 deletes it ([07](07-database-worker.md) §3.3). The manifest (task 3.1) replaces it.

## 2. Client database shim

`client-web/shims/database.ts` and `client-desktop/shims/database.ts` become one module driven by the manifest. Task 3.2.

- `read`, `user`, `maintenance`: an RPC, as now.
- `event`: no request. The shim returns a promise that resolves to the method's empty value: `undefined` for single inserts, `[]` for `addGamelogJoinLeaveBulk`, whose caller iterates the result (`src/coordinators/locationCoordinator.js:157-160`). It must be a promise, as it is today: some callers chain on it (`src/stores/notification/gameLogNotifications.js:54-63`, `src/stores/notification/index.js:201-209`).
- By argument: the shim applies the manifest's rule to the argument, and either makes the RPC or returns the empty value. The server applies the same rule again, so an old client cannot get round it.
- `server`: no request. The call rejects with a clear error. A client never reaches these in normal use, because the server has migrated the database before any client connects.
- A `user` write that returns a row of a pushed set (the game-log writers until release 4B, §1) tells the row router that an own write to that table is in flight, and hands it the returned key when the reply comes (§3.3).
- `onceForRow` and the `pipelineOnlyWrites` list are removed, here in task 3.2 and nowhere else (§9 does not list them again).

The shim ships in the same release as the server's refusal of `event` calls (§1), and only once REST observation (§5, task 3.3) is in.

## 3. Row push

### 3.1 On the server

The gate wraps each method that has a set in the table below on the facade object the server holds, the way `feed-dedup.ts` wraps seven today (the five feed writers, `addFriendLogHistory`, and `addNotificationToDatabase` for `groupChange`). When the original returns a row, the gate hands `{t: 'row', set, rows}` to the gateway, which publishes it once the write has committed: at once for a write outside a transaction, after the `COMMIT` for one inside a gateway transaction, and never if that transaction rolls back ([04](04-sync-channel.md) §3, [07](07-database-worker.md) §3.3). Publishing when the method returns would be too early: for a `user` write over RPC the request record is inserted and the `COMMIT` sent after the method, and either can fail. It wraps a method by its set, not its class: the game-log writers are `user` until release 4B (§1), and their rows are pushed from phase 3 all the same, whichever process wrote them. Without that, a browser's Game Log would not update live until 4B ([02](02-model.md) §8).

**Beneath `feed-dedup`.** Until task 3.6 deletes `feed-dedup`, the gate is installed before it, so it wraps the original method and `feed-dedup` wraps the gate. A duplicate `feed-dedup` collapses then never reaches the gate and publishes nothing. Wrapped the other way, the gate would publish a second `row` for the duplicate, because `feed-dedup` returns the first write's row for it (`server/src/feed-dedup.ts:278-283`).

| Set                                                                                                                                              | Table                                                                                                                                                | Methods                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `feed.gps`, `feed.status`, `feed.bio`, `feed.avatar`, `feed.onlineOffline`                                                                       | `feed_gps`, `feed_status`, `feed_bio`, `feed_avatar`, `feed_online_offline`                                                                          | the five feed writers                        |
| `gamelog.location`, `gamelog.joinLeave`, `gamelog.portalSpawn`, `gamelog.videoPlay`, `gamelog.resourceLoad`, `gamelog.event`, `gamelog.external` | `gamelog_location`, `gamelog_join_leave`, `gamelog_portal_spawn`, `gamelog_video_play`, `gamelog_resource_load`, `gamelog_event`, `gamelog_external` | the game-log writers, including the bulk one |

Each set names one table, so a pushed row carries its table.

**The ingest context.** From phase 4 the server runs each device line in its own asynchronous context ([06](06-device-channel.md) §4), and the gate reads it:

- A `gamelog_location` row written outside that context comes from the API path (`runSetCurrentUserLocationFlow`, `src/coordinators/locationCoordinator.js:90-118`). The gate records its id and `created_at` in the fork table `device_api_location` with the kind `apiLocation` ([07](07-database-worker.md) §7; the close records its own "left" rows there as `serverClose`), so that a later replay of the same visit can delete it ([06](06-device-channel.md) §5.8).
- The same context tells the server's request layer that a user or profile fetch was caused by a replayed line, which it then skips ([06](06-device-channel.md) §4).

### 3.2 On a client

One module, the row router, maps a set to the upstream action that adds a row to the UI.

| Set         | Client action                                                      |
| ----------- | ------------------------------------------------------------------ |
| `feed.*`    | `feedStore.addFeedEntry(row)` (`src/stores/feed.js:181`)           |
| `gamelog.*` | `gameLogStore.addGameLog(row)` (`src/stores/gameLog/index.js:422`) |

Both actions already apply the table's filter and search before inserting. Web clients gain a live Game Log from this in phase 3, because rows of the `user` game-log writers are pushed too (§3.1).

**The Bio alert comes from the pushed row.** Every other feed alert is raised by each client's own diff, as the diagram above shows. The Bio change is the exception, because its baseline is in the shared database, not in the client's memory. Upstream raises the alert in `applyUserProfileUpdate` only when the stored profile differs from the fetched one (`src/coordinators/userCoordinator.js:115-141`; `queueFeedNoty` at `:134`, the wrist feed's `addEntry` at `:135`). The server commits the `Bio` row and moves the baseline before it answers the client (§1.1, §5). So when the client then runs `applyPublicProfile` and reads the stored profile over RPC, it finds no difference and raises nothing. Another client applying the `observed` profile, or the server's own `refreshStaleUserProfile`, finds the same.

So for a `feed.bio` row the router also calls `notificationStore.queueFeedNoty(row)` and `sharedFeedStore.addEntry(row)`. The row `addBioToDatabase` returns is the feed object plus `rowId` (`src/services/database/feed.js:71`), which is the shape both functions take. Each client raises the alert once:

- if the client derived the same change itself (its read of the stored profile raced the server's commit), the database shim saw the dropped `addBioToDatabase` call (§2) and records its `(userId, bio)` for 60 seconds;
- the router skips the alert, but still adds the row, when the pushed row's `(userId, bio)` was recorded.

The alert passes through `playFilteredNoty` as any other, so the Bio filter settings and the resync mute apply. [02](02-model.md) §8 and [12](12-today-and-after.md) record that the Bio alert is now raised from the server's row.

A test checks that every feed or game-log writer that returns a row, `event` or `user`, has a set and a router entry. The same contract test checks the lookup `type`-to-table map (§3.3), and a drift test checks the router's reload (§3.5).

### 3.3 Pushes against table lookups

A pushed row and the reply to a table lookup travel on different connections, so they can arrive in either order. Without care, a row could appear twice or be wiped by a lookup result that predates it. Neither table deduplicates on insert (`src/stores/gameLog/index.js:188`).

- While a lookup for a table is in flight (`lookupFeedDatabase`, `searchFeedDatabase`, `lookupGameLogDatabase`, `searchGameLogDatabase`), the router holds that table's `row` messages. The shim makes the request, so it knows when one is in flight.
- While the client's own row-returning write to a table is in flight (the `user` game-log writers until release 4B, §2), the router holds that table's `row` messages too. Upstream adds the row its own write returns to the table itself (for example `src/coordinators/locationCoordinator.js:110-112`, the API-path location row a web client writes), and the push of the same row races the RPC reply.
- One task after the reply, the router applies the held rows.
- The router skips a row whose key was in the last lookup reply, was returned by the client's own write, or has already been applied.

**Row keys.** A row's key is `(table, rowId)`, not `rowId` alone: every feed and game-log table has its own id sequence, and one feed lookup returns rows from five tables (`src/services/database/feed.js:466-494`, a `UNION ALL`). Pushed rows take their table from their set (§3.1). Lookup rows carry `rowId` and `type` (`src/services/database/feed.js:510`, `:349`; `src/services/database/gameLog.js:858`, `:1077`), and the router maps `type` to the table:

| `type` in a lookup row           | Table                   |
| -------------------------------- | ----------------------- |
| `GPS`                            | `feed_gps`              |
| `Status`                         | `feed_status`           |
| `Bio`                            | `feed_bio`              |
| `Avatar`                         | `feed_avatar`           |
| `Online`, `Offline`              | `feed_online_offline`   |
| `Location`                       | `gamelog_location`      |
| `OnPlayerJoined`, `OnPlayerLeft` | `gamelog_join_leave`    |
| `PortalSpawn`                    | `gamelog_portal_spawn`  |
| `VideoPlay`                      | `gamelog_video_play`    |
| `StringLoad`, `ImageLoad`        | `gamelog_resource_load` |
| `Event`                          | `gamelog_event`         |
| `External`                       | `gamelog_external`      |

A contract test reads the `type` values the lookup and search queries produce (the literal `'…' AS type` columns, and the stored `type` and `resource_type` columns' writers) and fails on one the map does not list.

The set of applied keys is bounded: it holds the keys since the table's last lookup, up to 5,000 per table. On overflow the router runs that table's reload (§3.5) and starts again.

Both upstream loaders assign the table straight after the awaited lookup (`src/stores/feed.js:144-173`, `src/stores/gameLog/index.js:387-417`), which is why one task is enough.

### 3.4 Bursts

When a device reconnects with a backlog, thousands of rows can be committed in a few seconds. If more than 200 rows for one table arrive within a second, the router drops them and reloads that table once (§3.5).

### 3.5 Reloading a table

The router reloads a table itself, with the lookup read alone. It does not call upstream's loaders. `feedTableLookup` and `gameLogTableLookup` first write the table's filter settings (`src/stores/feed.js:145-147`, `src/stores/gameLog/index.js:388-389`), so calling them from the router would publish config writes nobody made, on every burst and every `changed` message.

The router's reload reads the same store state the loader reads (filter, VIP flag, search text, date range, excluded users) and calls the same database method (`lookupFeedDatabase` or `searchFeedDatabase`; `lookupGameLogDatabase` or `searchGameLogDatabase`), then assigns the result as the loader does (for the game log, after setting `isFriend` and `isFavorite`). This copies a few lines of upstream logic. A drift test compares the database calls and arguments in the router's reload with those in the two loaders and fails when upstream changes them.

The reload and its drift test are built in task 2.6, for the resync, and the router of task 3.2 reuses them. The router exposes this reload, per table, as its one public lookup read. Every reload goes through it: the burst rule (§3.4), the overflow of the applied set (§3.3), the `changed: gamelog` message (§4) and the resync's step 6 ([04](04-sync-channel.md) §7.1).

## 4. Sets that are re-read

Some changes cannot be pushed as rows. The server publishes `{t: 'changed', set}` and each client runs the set's loader after a 2-second pause. Task 3.2.

| Set              | Published when                                                                                          | Client loader                                                        | Why not a row push                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `friendLog`      | a friend-log row is written                                                                             | `friendStore.initFriendLogHistoryTable` (`src/stores/friend.js:943`) | Upstream adds the entry to its table before the write and whatever the write returns (`src/coordinators/friendRelationshipCoordinator.js:224`, `:284`, `:324`, `:449`). A pushed row would show twice. |
| `gamelog`        | a video row's title is filled in, or an API world-join row is deleted ([06](06-device-channel.md) §5.8) | the router's game-log reload (§3.5)                                  | The change targets a row by id; no upstream action applies it to a table from outside.                                                                                                                 |
| `tempAutoAccept` | the temporary auto-accept list changes                                                                  | the client shim's cache                                              | §7.4                                                                                                                                                                                                   |

`initFriendLogHistoryTable` only reads; it writes no setting.

The pause lets the client's own derivation run first, so the loader replaces the client's local entry with the stored row. If the client derives later than that, it shows the entry twice until the next load. This is display only and rare.

A change counts only once its write has committed, as for a `row` (§3.1): the coalescer is fed after the `COMMIT`, so a rolled-back write publishes nothing.

The server coalesces `changed` for a set to one message per second. A merged message carries `by: null` unless every change it stands for came from the same client, because a client ignores a `changed` it caused and would otherwise miss the others ([04](04-sync-channel.md) §2).

## 5. REST observation

```mermaid
sequenceDiagram
    participant A as Client A
    participant S as Server
    participant V as VRChat
    participant B as Client B
    A->>S: RPC to the VRChat proxy, GET a user
    S->>V: request
    V-->>S: response
    S->>S: apply the user to the server's stores, commit any feed row
    S-->>A: response
    S-->>B: observed, by A
    S-->>A: row, if a feed row was committed
    S-->>B: row, if a feed row was committed
    A->>A: applies its own response as now
    B->>B: applies the observed user
```

`WebApiShim.#observe` already sees every response body (`server/src/shims/webapi.ts:245-249`). It gains two duties. Task 3.3.

**Only VRChat's answers are observed.** A response is classified only if its final URL's host is the VRChat API host and no redirect left that host. This is task 0.2's rule, which the user cache and entity cache adopt first; today both classify by path alone (`server/src/user-cache.ts:116-141`, `server/src/entity-cache.ts:158-180`), so a client could plant a "user" served by any host. `#observe` is also handed the request's options, not the URL after redirects, so `#send` is changed to return the final URL ([13](13-access-control.md) §4.5). Which hosts the proxy will contact at all is [13](13-access-control.md)'s `Execute` host policy. A response is classified by its method, path and query, and only a successful one is applied. The query matters: hidden friend requests come from the same path as ordinary notifications, told apart only by `type=friendRequest&hidden=true` (`src/api/notification.ts:37-54`). Today's user cache classifies by method and path alone, which is enough for the paths it reads.

### 5.1 Apply

When the request came from a client and the response is one upstream would apply, the server applies it to its own stores with the upstream function the table in §5.2 names. The server's own requests already do this through upstream's code. The server then derives any row, and commits it.

Applying a response never sends a mutating request. A notification applied from a REST response goes through `handleNotification` only, never `handlePipelineNotification` (§7.2).

This is what makes [02](02-model.md) §5's property true for REST: the server has applied every response a client applies that can produce a row or drive server behaviour; the rest are listed as not observed, each with a reason (§5.2).

It adds no new kind of row. Today the same fetch makes the client derive and write the row itself.

### 5.2 Publish

The objects are sent as one `observed` message per response: to every other client when a client made the request (`by` is that client), and to every client when the server made it itself (`by: null`), so what the server's own polling and pipeline catch-up learn reaches clients too ([04](04-sync-channel.md) §4.3). Each client applies them with the same function, under the rules of §5.4. For most kinds, applying the same object twice produces no difference. `applyCurrentUser` is the exception: on a client that is not signed in it runs the first-login flow, which is why §5.4 gates it.

**Catch-up is tagged.** When the server's own catch-up produces the response, the message carries `catchUp: true`. The catch-up is upstream's `refreshNotifications` and `refreshFriends` after the server's pipeline reconnects or the server signs in to VRChat again (`src/services/websocket.js:75-83`; `superviseSession`, `server/src/session.ts:267`). It is the phase-3 replacement for phase 2's `resync: pipeline` ([04](04-sync-channel.md) §4.3), and a client applies it muted (§5.4).

The kinds are `user`, `currentUser`, `publicProfile`, `group`, `groupList`, `notification`, `hiddenFriendRequest` and `notificationV2`, and `groupInstances`, which takes over from today's group-instance relay.

| Response                                                                                                                                                                                                           | `kind`                | Applied with                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| one user (`src/api/user.ts:56`)                                                                                                                                                                                    | `user`                | `applyUser`                                                                                                                                                                                             |
| a friends-list page (`src/api/friend.ts:59`)                                                                                                                                                                       | `user`                | `applyUser`, per element                                                                                                                                                                                |
| user search results (`src/stores/search.js:81`)                                                                                                                                                                    | `user`                | `applyUser`, per element                                                                                                                                                                                |
| the current user, from a fetch or after a save (`src/api/user.ts:84`, `:98`, `:130`; `src/api/avatar.ts:117`, `:141`; `src/coordinators/authCoordinator.js:63`)                                                    | `currentUser`         | `applyCurrentUser`                                                                                                                                                                                      |
| a public profile (`src/api/user.ts:209`)                                                                                                                                                                           | `publicProfile`       | `applyPublicProfile` (`src/coordinators/userCoordinator.js:65`), which derives the `Bio` row (§1.1)                                                                                                     |
| one group (`src/api/group.ts:194`; `src/coordinators/groupCoordinator.js:330`, `:615`, `:725`, `:738`, `:817`, `:1146`)                                                                                            | `group`               | `applyGroup` (`src/coordinators/groupCoordinator.js:53`), which derives `groupChange` (§1.2)                                                                                                            |
| the current user's group list, `GET users/{currentUserId}/groups` (`src/api/group.ts:209-219`, from `getCurrentUserGroups`, `src/coordinators/groupCoordinator.js:832-853`; the apply calls at `:842` and `:1051`) | `groupList`           | `handleGroupList` (`src/coordinators/groupCoordinator.js:1047-1053`), which sets each item's `id` to its `groupId` before `applyGroup`                                                                  |
| a notifications page, from `refreshNotifications` (`src/stores/notification/index.js:771`)                                                                                                                         | `notification`        | `notificationStore.handleNotification`, per element                                                                                                                                                     |
| a hidden friend requests page, `GET auth/user/notifications?type=friendRequest&hidden=true` (`src/api/notification.ts:37-54`, from `src/stores/notification/index.js:811`)                                         | `hiddenFriendRequest` | `notificationStore.handleNotification`, per element, with `type` set to `ignoredFriendRequest` as upstream does (`:814`). The server also runs `logPendingFriendRequestImport` (`:820`); clients do not |
| a v2 notifications page (`src/stores/notification/index.js:791`)                                                                                                                                                   | `notificationV2`      | `notificationStore.handleNotificationV2`, per element                                                                                                                                                   |
| the user's group instances, which only the server's loop fetches (`src/api/group.ts:854`, from `src/stores/updateLoop.js:88-89`)                                                                                   | `groupInstances`      | `handleGroupUserInstances` (`src/coordinators/groupCoordinator.js:1130`)                                                                                                                                |

**Favourites** are not a kind and are not published as objects. They change the server's behaviour (auto-accept reads the local favourite friends; `localFavoriteFriendsGroups` selects them), so the server keeps its own copy current another way:

- after a client's `user` write to a local favourites table (appendix A §1, favourites row), the server re-runs the matching loader: `getLocalFriendFavorites`, `getLocalWorldFavorites` or `getLocalAvatarFavorites` (`src/coordinators/favoriteCoordinator.js:1133`, `:644`, `:873`);
- after a client's successful change to its VRChat favourites, the server re-runs `refreshFavorites` (`:357`). The proxy recognises the request by its method and path; this is observation of a request, not a kind. The requests are:
  - `POST favorites` and `DELETE favorites/{objectId}`, a favourite added or deleted (`addFavorite`, `deleteFavorite`, `src/api/favorite.ts:62-89`);
  - `PUT favorite/group/{type}/{group}/{userId}`, a favourite group saved (`saveFavoriteGroup`, `:105-121`);
  - `DELETE favorite/group/{type}/{group}/{userId}`, a favourite group cleared (`clearFavoriteGroup`, `:123-136`, from `src/views/Favorites/FavoritesFriend.vue:694` and the world and avatar pages). Without it the server's `favoriteFriends_` and `cachedFavoritesByObjectId` keep the cleared friends, and the "All Favorites" or "Selected Favorites" auto-accept still accepts them (`src/stores/notification/index.js:327-357`);
- a change to `localFavoriteFriendsGroups` reaches the server as a setting, whose listed side effect is `updateLocalFavoriteFriends` (§8.1).

Each re-run is debounced by 2 seconds. Other clients learn of the change as today, through their own requests and the `config` message.

**The contract test** covers every call of a function named `apply…` in `src/**`, found with a parser (task 0.12), not a regular expression. Each call is in one of three lists:

- **observed:** the call applies a proxied response and has a row in the table above. The entry also records the call site's argument expression as written, for example `{ ...json, type: 'ignoredFriendRequest' }` at `src/stores/notification/index.js:814`, or the `json.id = json.groupId` that `handleGroupList` does before its `applyGroup`. The kind's apply step reproduces that transformation, and the test fails when a call site's argument expression no longer matches the recorded one;
- **exempt:** the call site applies something that is not a proxied VRChat response, named by file and line with the reason: pipeline handlers in `src/services/websocket.js` (the server receives those frames itself), a partial object built locally (for example `src/api/group.ts:267`), a stored copy from the fork's user cache (`src/api/userCache.ts:74`, an overlay file), a user built from the game log (`src/stores/photon.js:1277`), the saved group list read at sign-in (`src/coordinators/groupCoordinator.js:798`), the reply to a group image upload (`src/api/group.ts:1158`), which the proxy does not support;
- **not observed:** the function, by name, with the reason it needs no observation: it produces no row and drives no server behaviour (for example `applyWorld`, `applyAvatar`, `applyInstance`), or it is a UI function (`applyAppFontFamily`, `applyThemeColor` and the other appearance functions).

The test fails on a call in none of the lists, on a listed name or call site it no longer finds, and if the scan finds no calls at all. It fails closed: a scan that matches nothing is a broken scan.

**Another user's group list is not observed.** `GET users/{userId}/groups` for a user other than the server's signed-in user (a profile's Groups tab, `src/components/dialogs/UserDialog/UserDialogGroupsTab.vue:572-573`) is answered but not applied or published. Its items carry that user's `isRepresenting` and `memberVisibility`, which `applyGroup` writes onto the current user's `myMember` (`src/coordinators/groupCoordinator.js:97-103`). Today that corrupts only the client that opened the profile; applied on the server and fanned out, it would corrupt every process. The proxy compares the path's user id with the signed-in user's. The `applyGroup` call inside `handleGroupList` is the same call site for both lists, so this rule lives in the classifier, not the contract test's lists.

This replaces `server/src/group-instance-relay.ts` and removes cause 1 of the Refresh burst: what the server's poll learns, every client learns.

### 5.3 Shared requests

The proxy shares one upstream request between identical `GET`s that are in flight at the same moment, including the server's own. Several clients resyncing together then cost one fetch per page.

There is no time-based cache. A cached answer could be stale after a write, and it is not needed: when the desktop looks up an unknown player, the response passes through the proxy and §5.1 puts the user in the server's cache before the server processes the same log line ([06](06-device-channel.md) §4).

### 5.4 Applying `observed` on a client

A client applies an `observed` message under four rules. Task 3.3, except the `resync-alert-mute` hook and the alert-sink scan of the last rule, which task 2.6 builds for the resync.

**Only while signed in.** A client applies `observed` messages only while `watchState.isLoggedIn` is true, and drops them otherwise. Its own sign-in flow loads the current state when it signs in. A `currentUser` message is applied only when `json.id` equals `userStore.currentUser.id`. Without these rules, a client on the Login page, at the 2FA prompt or in its start-up auto-login would sign itself in from the server's 5-minute `getCurrentUser` poll (`src/stores/updateLoop.js:68-71`):

- `applyCurrentUser` takes its signed-out branch (`src/coordinators/userCoordinator.js:792`, the signed-in test at `:806`), which ends in `runFirstLoginFlow(ref)` (`:952`);
- that sets the current user and calls `authStore.loginComplete()` (`src/coordinators/userSessionCoordinator.js:42-53`), which sets `watchState.isLoggedIn` and starts the avatar clean-up (`src/stores/auth.js:865-873`);
- none of the login-success flow runs (the pipeline socket, permissions), so the client is half signed in without anyone acting.

Scenario S40 ([09](09-tests.md)) checks that a signed-out client given `observed currentUser` stays signed out.

**The server's writes are not repeated.** `handleNotification` writes `recordNotificationDelivery` (`src/stores/notification/index.js:201-209`) and, for most types, `addNotificationToDatabase` (`:233`). It is synchronous, so both calls are made before it returns. While the link applies an observed `notification` or `hiddenFriendRequest` element, the client's database shim returns the empty value for these two methods. The server wrote both when it applied the same response. Without this rule every client would send two `user` writes per element of every observed page, N times today's volume. From release 4B both methods are `event`, and the shim drops them anyway. The flag lives in the client seam shims, which the link reaches through the actions the shims inject into it ([08](08-structure-and-tooling.md) §2), so the link imports nothing from `vrcx/`.

**Catch-up is applied muted.** A message tagged `catchUp: true` (§5.2) is applied with the resync flag set, the same flag a resync sets ([04](04-sync-channel.md) §7.1, step 4), and the flag is cleared after it. Every client missed the same pipeline frames, because frames reach clients only through the server. So without the flag each client would derive the same online, location and status changes from the friends pages, stamp them "now", pass the 60-second filter (`src/stores/notification/index.js:871`), and raise a burst through `queueFeedNoty` and `queueFriendLogNoty`, on every desktop including one in VR. Rows still arrive and tables still update. Scenario S41 ([09](09-tests.md)) checks that a server pipeline reconnect raises no alert in any client.

**Every alert path is muted (contract test).** The mute works only while every alert passes through the two hooked functions, `playNotyAlarm` and `playNoty` (`src/stores/notification/index.js:867`, `:886`; the hook is `patches/fork-hooks/resync-alert-mute.patch`). `playNotyAlarm` itself is new upstream since v2026.11.14, so an upstream release can add an alert path. A test parses `src/stores/notification/**` and finds every call to an alert sink:

- `playNotificationAlarm` and `flashWindow` (today at `:879-880`, inside `playNotyAlarm`);
- `playNotyTTS` (`:964`) and `speak` (`:1029`, inside `playNotyTTS`, `:1017`);
- the overlay dispatch functions `displayDesktopToast`, `displayOverlayNotification`, `displayXSNotification` and `displayOvrtNotification` (defined in `src/stores/notification/overlayDispatch.js`, called at `:977-1006` inside `playNoty`).

Each call must sit inside a hooked function, or inside a function called only from one (`playNotyTTS`). A sink's own body, such as `desktopNotification` inside `displayDesktopToast`, is part of the sink. The test fails on a sink call anywhere else, if either hooked function is missing or no longer holds the hook's condition, and if it finds no sink calls at all.

## 6. Relay policy

Each pipeline event type has one policy. Task 2.5.

| Policy  | Meaning                                                                                | Types                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| raw     | sent as `vrc`; the client runs upstream's handler                                      | `notification-v2`, `notification-v2-delete`, `notification-v2-update`, `see-notification`, `hide-notification`, `response-notification`, `friend-add`, `friend-delete`, `friend-online`, `friend-active`, `friend-offline`, `friend-update`, `friend-location`, `user-update`, `user-location`, `group-joined`, `group-left`, `group-role-updated`, `group-member-updated`, `instance-queue-joined`, `instance-queue-position`, `instance-queue-ready`, `instance-queue-left`, `content-refresh`, `instance-closed`, `economy-update` |
| derived | the server sends its own message; the client applies it with a named upstream function | `notification`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**`notification` between tasks 2.5 and 3.4.** The derived `notification` message and the clients' switch to `handleNotification` alone are built in task 3.4 (§7.2), with the automatic replies moving to the server. Until then, 2.5 relays `notification` raw, as today, and lists it as "derived from 3.4", so clients keep upstream's handler, replies included. Making it derived in phase 2 instead would move the automatic replies to the server a phase early; that is owner question P2-Q1 ([10](10-delivery-plan.md) §8), and raw until 3.4 is the recommendation.

Both lists are written out. There is no "everything else" policy. A test reads the `case` labels of `handlePipeline` in `src/services/websocket.js` (`:186`, 27 labels today) with a parser and fails if a label is in neither list, if a listed type is no longer a label, or if it cannot find the function or any labels. A new upstream event type is then a failing test at the next sync instead of a silent gap, and someone decides its policy.

A raw type's handler runs in every process. `content-refresh` with a `print` `created` frame reaches the old-print clean-up (`src/services/websocket.js:489-491`); §7.3 keeps that on the server.

## 7. Automatic actions

Task 3.4.

### 7.1 What a client may still send on its own

The rule is about mutating requests. A client that nobody clicked in sends no `POST`, `PUT` or `DELETE` to VRChat. Automatic `GET`s still run in every process that reaches them, as they do today ([01](01-problems.md) §4). They change nothing at VRChat, the proxy shares concurrent identical ones (§5.3), and REST observation (§5) makes their results the server's too:

| Automatic `GET`                                                           | Source                                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| a friend's status after a friend-add or friend-delete                     | `getFriendStatus`, `src/coordinators/friendRelationshipCoordinator.js:196`, `:432`    |
| an avatar, when it is added to the avatar history                         | `getAvatar` in `addAvatarToHistory`, `src/coordinators/avatarCoordinator.js:203`      |
| a friend's public profile, at most once a day per friend                  | `refreshStaleUserProfile`, `src/coordinators/userCoordinator.js:146-162`, from `:652` |
| an instance, to name the world in an invite                               | `queryRequest.fetch('instance', …)`, `src/stores/notification/index.js:240`           |
| the current user's inventory and the store, when the setting is turned on | the settings watchers, `src/stores/notification/index.js:164-184` (§7.5)              |

A check fails on any non-`GET` VRChat request sent by a client without a user action. It has two parts:

- **harness:** scenario S14 ([09](09-tests.md)) counts every request at the fake VRChat by the caller the server records (`server/src/rpc-caller.ts`). Every non-`GET` that no scripted click caused must come from the server itself. There is no listed exception any more.
- **static:** a parser scan starts at each `handlePipeline` case and each `observed` and `notice` handler, follows the functions they call through `src/**`, and lists every request call it reaches with its HTTP method. A non-`GET` reached from a client path fails the scan unless it is on the server-only list of this section (the automatic replies, the old-print clean-up). Like the other scans, it fails if it finds nothing.

### 7.2 Automatic replies

Pipeline `notification` is the one type with replies attached (`src/services/websocket.js:213-226`).

- The server keeps upstream's behaviour: `handleNotification`, then `handlePipelineNotification`, which sends the auto-accept or auto-decline.
- Clients receive a `notification` message and call `notificationStore.handleNotification` only. They never reach `handlePipelineNotification`.

The server has the information it needs in phase 3: without a game-log location, upstream falls back to the API location (`src/stores/notification/index.js:313-324`). From release 4B it has the real one.

### 7.3 Old-print clean-up

Decision D9 ([10](10-delivery-plan.md) §8), decided: the old-print clean-up runs on the server only.

`tryDeleteOldPrints` (`src/stores/gallery.js:582-624`) deletes the oldest prints when the account is near its limit and the setting is on. It runs at sign-in (`:124-126`) and on every pipeline `content-refresh` frame for a created print (`src/services/websocket.js:489-491`). Today every process runs it, and the second delete of a print gets a 404.

- The server runs it on both paths: it signs in, and it receives the pipeline frames itself.
- A client does not delete, but it still refreshes. The sign-in path calls the store's private function directly (`src/stores/gallery.js:124-126`), so no alias or store override can reach it. The function is also upstream's only print-table refresh on a created-print frame: `refreshPrintTable` runs at its start and end (`:586`, `:623`), and the frame handler's `else` branch, which refreshes for other actions, excludes `created` (`src/services/websocket.js:489-494`). A hook that returned at the top would leave an open Gallery print tab stale, without the new print and still listing prints the server deleted.
- So the hook sits after the setting check and the two refreshes (`:583-587`) and before the deletion. In a client attached to a server it returns there. The client keeps upstream's refreshes, and it refreshes the print table again when the old-print `notice` arrives (§7.6), so prints the server deleted leave the list. The hook is a fork-hooks patch, listed in [10](10-delivery-plan.md) §6.1. No compile-time flag tells a headless desktop from a local one (`LINUX` is true in both), so the hook is an import of the fork's mode helper, `src/shared/utils/serverAttached.js` (a new overlay file, true in a web client and in a headless desktop, read at call time), and one condition. `gallery.js` has no patch today, so this makes it a patched file, with a row in the sync notes ([10](10-delivery-plan.md) §6.2). Local mode is unaffected. [12](12-today-and-after.md) records the behaviour.
- Its toast, "Old print automatically deleted: …" (`src/stores/gallery.js:614-618`), is relayed as a `notice` (§7.6).

### 7.4 The temporary auto-accept list

The list (`src/shared/utils/tempAutoAccept.js`, a fork overlay file, with the desktop's store in `src-electron/tempAutoAcceptStore.js`) is kept per app today. The desktop's main process keeps it in a file tied to the system's boot time, and a browser keeps it in `sessionStorage`. The server's copy is always empty, so only the app that turned it on answers requests. It survives an app restart or update but not a system restart.

From phase 3 clients no longer answer requests (§7.2), so the list moves to the server, and the server's copy becomes the one `handlePipelineNotification` reads. On clients the module is replaced by a shim with the same exports that reads and changes the server's list over the `tempAutoAccept` RPC target (`get`, `setEnabled`, `setUserIds`; [13](13-access-control.md) §4.4.1) and refreshes on `changed`.

On the desktop the replacement goes through a mode dispatcher, `client-desktop/shims/temp-auto-accept-dispatch.ts`, like the other desktop aliases (`database-dispatch.ts`, `config-dispatch.ts`, `update-loop-dispatch.ts`). In headless mode it picks the RPC shim; in local mode it keeps the overlay module, so local mode keeps its main-process list. The web client aliases the module to the RPC shim directly. A test checks that the shim has every export the overlay module has.

**Where the server keeps it.** The overlay module persists the list through `window.electron` or `sessionStorage` (`persist()`, `overlay/src/shared/utils/tempAutoAccept.js:83`), and the server has neither, so without more its list would be memory-only and a redeploy would clear it. The server keeps it in a server-only config key, `VRCXHeadless_TempAutoAccept`, holding `{enabled, userIds, enabledAt}`. The key is on [13](13-access-control.md) §4.2's server-only list, so no client reads or writes it through the `config` target; the `tempAutoAccept` target is the only way in. Each change publishes `changed: tempAutoAccept`.

How long the list lasts on a server that runs for weeks is decision D4 in [10](10-delivery-plan.md) §8, taken by the owner on 10 December 2026: it survives server restarts and switches itself off a set time after it was turned on, which `enabledAt` measures. The time is configurable, which goes beyond the original recommendation of a fixed 12 hours: a shared setting, `VRCXHeadless_tempAutoAcceptHours`, shown in the Auto Change Status dialog's list, 12 hours by default, from 1 to 72, with no "never". It is a row of the settings table (§8.1), so the server applies a change at once (the list then ends at its new time, which may be now) and every client shows it live.

A list turned on before the upgrade lived in the app, so after it the server's list starts empty and must be turned on again. The release notes of the MINOR that moves it say so ([12](12-today-and-after.md) §1).

### 7.5 Inventory and free-store checks

`checkInventoryBundles` and `checkFreeStoreItems` (`src/stores/notification/index.js:1199`, `:1267`) are `GET`s that open a dialog listing new bundles or free store items. Every 3 hours they run only in the server's loop (`src/stores/updateLoop.js:133-137`): the web client's loop is a no-op and the desktop's headless loop runs only local checks. So today their dialogs open on the server, which has no screen.

The server watches the two dialogs' state (`inventoryBundleDialog`, `freeStoreItemDialog`, both exported by the store) and relays each opening as a `notice` carrying the items. A client adds the items whose id its dialog does not already hold, and shows the dialog. No upstream patch is needed.

The settings watchers (`src/stores/notification/index.js:164-184`) also run the checks when the setting is turned on. With the settings table (§8.1) the server applies the change and runs the check; its result reaches clients as a `notice`. Clients do not run the 3-hourly check. They do send the watcher's `GET`: when the setting is turned on, every connected client applies it live (§8.2), and its own watcher sends the same `GET`; the proxy shares it with the server's while both are in flight (§5.3), and the dialog merges by id, so nothing shows twice. Suppressing the client's watcher would need an upstream patch for no gain in data.

### 7.6 Notices: what the server did on the user's behalf

Upstream raises these toasts or dialogs in the same code that acts:

| Notice                                | Source                                              |
| ------------------------------------- | --------------------------------------------------- |
| "Auto invite sent to …"               | `src/stores/notification/index.js:388-392`          |
| "Auto declined friend request from …" | `src/stores/notification/index.js:418-422`          |
| "Status automatically changed to …"   | `src/coordinators/userCoordinator.js:1164-1168`     |
| "Old print automatically deleted: …"  | `src/stores/gallery.js:614-618`                     |
| the inventory-bundle dialog           | `src/stores/notification/index.js:1225-1231` (§7.5) |
| the free-store-item dialog            | `src/stores/notification/index.js:1317-1323` (§7.5) |

Once only the server acts, the toast fires only on the server, which has no screen. So the server's toast stand-in (`server/src/shims/toast.ts`) publishes the four toasts as a `notice` message, and each client shows it with the same text. The texts are fixed English strings in upstream, so the client shows exactly what it shows today. A contract test checks that each pattern still matches a toast text in `src/**`, so an upstream rewording fails at the next sync.

Today the first two appear because every client sends its own request, which is the duplicate this section removes. The third never reaches a client today: Auto Change Status runs only on the server (`src/stores/updateLoop.js:115`). Nor do the two dialogs.

Other server toasts, such as API errors from the server's own polling, stay in the server log, as now.

## 8. Settings

Task 3.5. This section replaces the earlier design that sent each settings store's state to the server and applied it with `$patch`. That design diffed `$state` on every change, could carry runtime fields that are not settings, and needed a second RPC beside the config write.

### 8.1 To the server: the key-to-field table

Settings stores cannot be re-read: their initialisers are private ([01](01-problems.md) §6). Every setter assigns a ref and then writes one config key (`src/stores/settings/general.js:217-220`, `:279-282`). The server already receives that write: the client's `configRepository.set*` call reaches it over the `config` RPC.

So a settings change travels as an ordinary `config` write, and there is no separate `settings` RPC target. The server applies a setting from the config write it has just committed, in the same request. A fork-owned table maps each settings key to the field it sets:

| Column      | Holds                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| key         | the config key, as the setter writes it                                                                                             |
| store/field | the store and the refs the initialiser assigns from the key: one ref, a field set, or a named apply function (below)                |
| parse       | the typed getter and default the store's initialiser uses (`getBool`, `getInt`, `getFloat`, `getString`, JSON parse), and any clamp |
| type        | the value type the write must have (§8.5)                                                                                           |
| effect      | the setter's side effect that matters to the server, where there is one                                                             |
| whole-value | whether the value is one JSON document that two clients could overwrite (§8.4)                                                      |

**Where the table lives.** Both sides need it: the server to apply a write, and clients for the whole-value list that decides when a write carries `base` (§8.4) and for the live apply (§8.2). So the table's data is in `shared/protocol/settings-keys.ts` ([08](08-structure-and-tooling.md) §1), and the apply code (the field assignment and the effect) is on each side, beside the stores it touches.

After the write commits, the server re-reads the key through the row's parse rule, assigns the field, and runs the listed effect. There is no `$subscribe` diff, no `$patch` of arbitrary state, and one RPC per change. A write to a key that is not in the table is stored as now and changes no server state.

**One key, several fields.** Most keys feed one ref. Some feed several, and assigning only one would leave the others stale. `VRCX_sidebarSortMethods` feeds four: the initialiser assigns `sidebarSortMethods` and, when it holds three entries, `sidebarSortMethod1` to `sidebarSortMethod3` (`src/stores/settings/appearance.js:277-282`); the setters write the key from either side (`:626-648`). So a row's store/field may be:

- one ref;
- a field set, assigned together from the parsed value with the initialiser's rule (for `VRCX_sidebarSortMethods`: the array, then its three elements when its length is 3);
- a named apply function in the fork's settings module, for a key whose initialiser does more than assign (a migration, a merge with defaults). The function copies the initialiser's lines for that key, and the drift test below covers it.

A contract test reads each settings store's initialiser and checks that every key it reads is in the table or on the exclusion list (`VRCXStorage`-backed fields, which are machine-local), and that the row's getter and default match the initialiser's. It also follows each key's parsed value through the initialiser and checks that the row's field set names every ref assigned from it. A row naming an apply function is compared with the initialiser's lines for its key, as the router's reload is (§3.5). An upstream change to a default, a new setting or a new field fed by an old key then fails at the next sync.

**Fields outside the settings stores.** The table also covers fields that drive server behaviour but live elsewhere, with their side effects:

| Key                                  | Field                                                                  | Effect on the server                                                                                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VRCX_clearVRCXCacheFrequency`       | `vrcxStore.clearVRCXCacheFrequency` (`src/stores/vrcx.js:143`, `:241`) | `updateLoopStore.setNextClearVRCXCacheCheck`, as the settings dialog does (`src/stores/settings/advanced.js:976-977`); the loop reads the field (`src/stores/updateLoop.js:103-105`) |
| `VRCX_autoUpdateVRCX`, `VRCX_branch` | `vrcxUpdaterStore.autoUpdateVRCX`, `branch`                            | the server's update check (`src/stores/updateLoop.js:95-97`)                                                                                                                         |
| `VRCX_localFavoriteFriendsGroups`    | `generalSettingsStore.localFavoriteFriendsGroups`                      | `friendStore.updateLocalFavoriteFriends`, as `setLocalFavoriteFriendsGroups` does (`src/stores/settings/general.js:178-182`)                                                         |
| the Discord presence options         | the Discord settings fields                                            | `saveDiscordOption` (`src/stores/settings/discordPresence.js:386-390`), which reschedules the update; inert on the server                                                            |

The local favourite groups themselves are not a settings key; the favourites rule in §5.2 keeps them current. Others found while the table is written are added with their effect; the table is the place to look.

**Watchers on settings fields.** Some upstream watchers act when a settings field changes. They are listed and decided:

| Field                                                        | Watcher                                                                                             | Decision                                                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `inventoryBundleNotifications`, `freeStoreItemNotifications` | `checkInventoryBundles`, `checkFreeStoreItems` (`src/stores/notification/index.js:164-184`), `GET`s | The server runs them when it applies the field; the result reaches clients as a `notice` (§7.5). |
| `sidebarSortMethods`                                         | `rebuildSortedFriends` (`src/stores/friend.js:369-374`)                                             | Local work only, no request. Runs on the server when it applies the field, harmlessly.           |

A contract test lists the `watch` calls in `src/stores/**` whose source reads a settings store and fails on one this table does not list.

**Never sent.** Runtime and UI fields are not settings and are never applied from outside: Discord state, `currentUserInventory`, dialog flags, `isDarkMode`, `currentCulture`, the text-to-speech voice list, `trayDot.loaded`. The table is an allow-list, so they cannot be reached: nothing sends store state, and only a key in the table assigns a field.

Side effects in the server's stores are limited to its inert native calls ([06](06-device-channel.md) §7).

### 8.2 Between clients

A `config` message feeds today's logic in `client-web/shims/config-sync.ts` (`handleConfigFrame`, `:72-93`):

- every key updates the client's config cache, silently;
- a key in the table is applied live: the value is parsed with the row's rule and assigned to the client's store field, with the link muted while it applies so nothing echoes, and the row's effect runs; a key with a registered live setting uses it as today;
- a table key whose client-side effect cannot be run from outside (for example one that applies a theme) shows the reload prompt, as today;
- a key not in the table never prompts. The non-setting keys the server writes are in this group: `isGameNoVR`, `VRCX_lastGameSessionMs`, `VRCX_friendNumber_*`, `VRCX_lastStoreTime_*`, `VRCX_failedFreeListingIds_*`, `VRCX_lastAvatarCleanupDate_*`, `VRCX_hideYoutubeBotErrorPrompt`, `VRCX_databaseVersion`.

Today any key without a live setting prompts, so a server-side write such as `isGameNoVR` would ask every client to reload.

### 8.3 Publishing config writes

Which writes are published is the sync channel's rule, in [04](04-sync-channel.md) §2.1. This section lists what the settings design adds to it.

Today only a client's write over RPC is relayed (`server/src/http-server.ts:533-547`; the frame is built in `server/src/config-sync.ts`). Today's frame already leaves out a value over 64 KiB, and the client then drops its cached copy; the `config` message keeps that rule.

- A client's write is published to the other clients. A write the server ignored (§1.3) is not stored, so there is nothing to publish.
- A write is published after it commits with its version and request record, and not at all if that transaction rolls back ([04](04-sync-channel.md) §3).
- A write the server makes itself is published only if its key is on the publish allow-list: the table's keys and the non-setting keys listed in §8.2. The server's flows write settings too (for example `isGameNoVR`, `src/coordinators/gameCoordinator.js:40`).
- Secrets and server-only keys are never published ([13](13-access-control.md) §4.2, §4.3). `savedCredentials` is the case that matters: the server rewrites it every hour through `updateStoredUser`, with the session cookies in it (`src/stores/auth.js:388-411`, from `src/stores/updateLoop.js:76`).
- `VRCX_currentUserGroups_*` stays unpublished, as today (`server/src/config-sync.ts:25`).
- A write whose value equals the stored value is not published, and does not raise the key's version (§8.4). Upstream's loaders rewrite unchanged values often. A raised but unpublished version would make every other client's next write of that key spuriously stale.

### 8.4 Concurrent writes to whole-value keys

Some keys hold one JSON document a person edits as a whole: `sharedFeedFilters`, `VRCX_autoAcceptInviteGroups`, `VRCX_autoAcceptInviteStatuses`, `VRCX_autoStateChangeGroups`, `VRCX_autoStateChangeInstanceTypes`, `VRCX_localFavoriteFriendsGroups`, `VRCX_sidebarFavoriteGroups`, `VRCX_trayDotRules`. Two clients editing from stale copies would each overwrite the other's change, and the last write wins silently.

`VRCX_trustColor` is not on the list. It is one JSON document, but upstream's appearance initialiser resets it to the defaults at every start, in every process, and assigns the defaults to the field whatever was stored (`src/stores/settings/appearance.js:284-287`). A colour set in Settings (`:782-783`) lasts only until the next start of any process, the server's included. A version check would protect a value that does not survive a restart, so its table row is a single value and the last write wins. The row is marked "reset at start", and the contract test that compares rows with the initialiser (§8.1) expects the reset; an upstream change that keeps the stored colours fails it, and the key is reconsidered at that sync.

- The server keeps a version per key, raised in the same transaction as each write that changes the stored value, in the fork table `config_version` ([07](07-database-worker.md) §7). A key never written has version 0. A write whose value equals the stored value changes nothing, raises no version and is not published (§8.3).
- **Every read carries the version.** From task 3.5 the reply to a `config` read (`getString`, `getBool` and the other getters) carries `{value, version}` instead of the bare value. The config shim records the version beside the cached value and returns only the value, so `configRepository`'s signatures do not change. Each `config` message and, from task 5.1, the snapshot (§8.6) carry the version too. A client therefore holds a version for every key it has read. Before this, versions reached a client only through `config` messages and write replies, so a client that started and then edited a whole-value key had none.
- A successful write returns the key's version as `result.version`, and the shim records it.
- A client's write of a whole-value key must carry `base`, the version its value was based on, beside the write's arguments in the RPC request. The config shim fills it from its cache. If `base` is older than the server's version, the write is refused with `staleBase`, and the reply carries the current value and version. The client then applies the current value to its cache and store field (link muted) and shows it, so the person sees the other change and can redo theirs.
- A whole-value write with no `base` is refused the same way. Every path that gives a client a value also gives its version, and upstream's code reads a whole-value key before it writes it (the initialisers read every key at start), so a missing `base` means a client that never read the key, or an old client. A write equal to the stored value is accepted whatever its `base`, because it changes nothing.
- Other keys are single values; the last write wins, as today.

Scenario S34 ([09](09-tests.md) §2) checks that a stale write is refused and that the database and the server's store agree. The request and reply fields are in [appendix B](appendix-b-schemas.md) §3 and §3.2.

### 8.5 Validation

A client's config write to a table key is checked against the row before it is stored: the value must have the row's type, and a JSON value must parse. At every depth of a JSON value, the keys `__proto__`, `constructor` and `prototype` are refused. A refused write returns an error to the caller and is not stored. Key-level access rules (server-only keys, the keys of §1.3) are [13](13-access-control.md)'s and §1.3's.

### 8.6 Settings snapshot

Phase 5 (task 5.1) gives clients a snapshot of the config keys at connect, so a client does not read each key over RPC.

- **The snapshot is a read path, under the read rules.** Each entry is built by the one config read function in `server/src/rpc-access.ts` ([13](13-access-control.md) §4.3), the function the `config` getters use. Server-only keys are left out, `savedCredentials` is the redacted copy, and the read-only overrides apply (`enablePrimaryPassword` reads `false`). Every other path that returns a stored config value goes through the same function: the `config` message relay (§8.3), the snapshot, and the `request.status` replies ([03](03-guarantees.md) §5.1). Without it the snapshot would send the stored `savedCredentials` string, with passwords and cookies, to every client at connect. Scenario S36 ([09](09-tests.md)) reads each path, including the snapshot.
- Keys are stored lowercased (`src/services/config.js:6-8`), so lookups in the snapshot normalise the key the same way.
- The client reproduces the typed getters' rules: `getBool` is true only for the string `'true'`, `getInt` and `getFloat` parse and fall back to the default, and the stored string `'undefined'` means missing (`src/services/config.js:42`). `getObject` and `getArray` parse inside `ConfigRepository`, not in the caller: a value that is not valid JSON, or is not an object, gives the default, and `getArray` also gives the default for an object that is not an array (`src/services/config.js:121-152`). A property test compares the client's getters with `ConfigRepository` on the same stored strings.
- The cache is keyed by the lowercased key and holds the stored string with its version; each getter applies its own rule to that string. Today's shim cache is keyed by the key as typed (`client-web/shims/config.ts:111-133`), so a write and a read of the same key in different case miss each other, and a value the client wrote is returned as written to any getter (`:112`, stored at `:126`), so a `setBool` followed by a `getString` returns a boolean, and a `setObject` followed by a `getString` returns the object. Task 5.1 fixes both.
- A value over 64 KiB is left out of the snapshot and fetched by RPC when read, as today's frame does.
- The snapshot carries each key's version (§8.4).
- Open owner questions P5-D1 to P5-D3 ([10](10-delivery-plan.md) §8), with the planner's recommendations: how a client tells a key removed since it last read from one it never had (recommended: the snapshot lists removed keys with their versions, so a `config` message held during a resync cannot bring a removed value back, [04](04-sync-channel.md) §7.1); the method's name (recommended: `config.snapshot`); and whether the snapshot carries the redacted `savedCredentials` (recommended: yes, as S36 reads it, while the shims never answer a read of that key from their cache).

### 8.7 Spike SP2

SP2 ([09](09-tests.md) §6) tests this design before task 3.5 is committed to:

- start-up sends nothing: a client that connects and loads its settings makes no config write unless a person changes something, except upstream's init-time writes, which are listed and expected:
  - the appearance initialiser rewrites `VRCX_trustColor` to the defaults whenever the stored value differs from them (`src/stores/settings/appearance.js:284-286`). It runs on the server too, so once the server has started the stored value is the defaults and a client's initialiser writes nothing. A rewrite that does reach the server with the stored value raises no version and is not published (§8.3, §8.4). The same reset is why the key is not a whole-value key (§8.4);
  - the `sharedFeedFilters` migration writes the key and removes `VRCX_queueReadyAlarm` once, when the stored filters have no `alarm` section (`src/stores/settings/notifications.js:512-513`);
  - the spike adds any other it finds to this list, and the check fails on a write that is not on it;
- two clients changing settings at the same time leave the database and the server's store fields equal;
- runtime fields are never sent or applied;
- `clearVRCXCacheFrequency` changed in a client changes the server's loop schedule;
- the watchers of §8.1 are all listed, and each behaves as decided.

## 9. What is deleted

Task 3.6.

- `server/src/feed-dedup.ts` and its test, only after the `groupChange` rule (§1.2) and the `event` class of `setUserProfile` (§1.1) are in. Before then it is the only guard against duplicate `groupChange` rows. Once it is gone, the gate (§3.1) is the outermost wrapper of those methods.
- `server/src/group-instance-relay.ts` and the server's special case for `groupChange` notifications. The `dedupe-group-changes` command stays, for rows already stored.
- The `vrcx-headless-config-changed` and `vrcx-headless-group-instances` frames.

The shims' `onceForRow` and `pipelineOnlyWrites` are not here: they go in task 3.2 (§2).
