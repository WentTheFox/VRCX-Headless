# Commit gate

How the server is the only process that commits what VRChat's events cause, how the rows it commits reach every client, how it learns what clients fetch, and how automatic actions and settings live on the server. The [overview](README.md) describes the whole model; the messages travel on the [sync channel](sync-channel.md), the writes run on the [database worker](database-worker.md), and the RPC rules are in [access control](access-control.md).

A **commit** here is either a database row derived from an event (a feed row, a friend-log entry, a game-log row, a notification) or a request to VRChat that changes something (anything but a `GET`) that nobody clicked for. The server makes both. Automatic `GET`s still run wherever upstream's code reaches them.

## Compute anywhere, commit once

Upstream's flows mix three things in one function: the state the UI needs, the alert, and the database write. A feed event ends like this (`src/coordinators/userEventCoordinator.js`):

```js
notificationStore.queueFeedNoty(feed); // alert
sharedFeedStore.addEntry(feed); // wrist feed
const persistedFeed = await database.addGPSToDatabase(feed);
if (persistedFeed) {
  feedStore.addFeedEntry(persistedFeed); // table
}
```

Separating these would mean editing upstream everywhere. The fork owns one seam in this shape: `database`. On a client it is the fork's shim, which answers an event-derived write with nothing, so upstream's own `if (persistedFeed)` keeps the entry out of the table. The server, running the same flow on the same input, writes the row and pushes it; the client adds it through the same `addFeedEntry`. Every process still computes the event and raises its own alerts from its own state; only the write moves.

This is safe because the server sees every input a client sees: pipeline frames reach clients only through the server, VRChat answers reach clients only through the server's proxy (and the server applies those that can produce a row, see [REST observation](#rest-observation)), and game-log lines reach the server over the [device channel](device-channel.md). A write a client drops is never the only record of an event.

| Part                                          | Server                                                                                                                                                                                        | Client                                                                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database manifest: who may call each method   | [`shared/protocol/db-manifest.ts`](../../shared/protocol/db-manifest.ts), enforced in [`server/src/http/rpc-db-policy.ts`](../../server/src/http/rpc-db-policy.ts) and `server/src/rpc.ts`    | [`client-web/shims/database-core.ts`](../../client-web/shims/database-core.ts)                                                                        |
| Row push (`row`) and re-read sets (`changed`) | [`server/src/commit/gate.ts`](../../server/src/commit/gate.ts), [`changed.ts`](../../server/src/commit/changed.ts)                                                                            | [`shared/link/row-router.ts`](../../shared/link/row-router.ts)                                                                                        |
| REST observation (`observed`)                 | [`server/src/ingest/rest-observer.ts`](../../server/src/ingest/rest-observer.ts), [`rest-apply.ts`](../../server/src/ingest/rest-apply.ts)                                                    | [`shared/link/observed.ts`](../../shared/link/observed.ts)                                                                                            |
| Relay policy (`vrc` or derived)               | [`shared/protocol/relay-policy.ts`](../../shared/protocol/relay-policy.ts), `server/src/sync/pipeline-tap.ts`                                                                                 |                                                                                                                                                       |
| Automatic replies (`notification`)            | [`server/src/sync/notification-relay.ts`](../../server/src/sync/notification-relay.ts)                                                                                                        | `applyServerNotification` in `client-web/shims/link-actions.ts`                                                                                       |
| Notices (`notice`)                            | [`server/src/commit/notices.ts`](../../server/src/commit/notices.ts)                                                                                                                          | `applyNotice` in `client-web/shims/link-actions.ts`                                                                                                   |
| Temporary auto-accept list                    | [`server/src/features/temp-auto-accept.ts`](../../server/src/features/temp-auto-accept.ts)                                                                                                    | [`client-web/shims/temp-auto-accept-core.ts`](../../client-web/shims/temp-auto-accept-core.ts)                                                        |
| Settings (`config`)                           | [`server/src/db/config-versions.ts`](../../server/src/db/config-versions.ts), [`server/src/commit/settings-apply.ts`](../../server/src/commit/settings-apply.ts), `server/src/config-sync.ts` | [`client-web/shims/config-repository.ts`](../../client-web/shims/config-repository.ts), [`settings-live.ts`](../../client-web/shims/settings-live.ts) |

The desktop client uses the web client's modules with its own transport (`client-desktop/shims/database.ts`, `config.ts`, `temp-auto-accept.ts`, `link-actions.ts`). In local mode the desktop's dispatchers (`database-dispatch.ts`, `config-dispatch.ts`, `temp-auto-accept-dispatch.ts`) keep upstream's modules, and none of this applies.

## Database manifest

[`shared/protocol/db-manifest.ts`](../../shared/protocol/db-manifest.ts) gives every method of the server's `database` facade one entry. It is plain data with two pure rules (`classifyDbCall`, `emptyDbValue`) and no upstream import, so the server, both client shims and the tests read the same table. Look there for the class of a method; this section explains the classes and the cases that need thought.

| Class         | A client may call it | Notes                                                                                                                                                                                                          |
| ------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`        | yes                  | Classed by name; each name is listed, never a pattern, so a method upstream adds later is not let in unseen. Some size arguments are clamped.                                                                  |
| `user`        | yes                  | A write a client makes on the user's behalf (memos, favourites, tags, deletes, caches it builds on demand). Run in one transaction of its own with its request record ([database worker](database-worker.md)). |
| `event`       | no                   | A row derived from VRChat's events, or a baseline a derivation compares against. Only the server commits it.                                                                                                   |
| `maintenance` | yes                  | `vacuum` and `optimize`; never inside a transaction, sent with no timeout.                                                                                                                                     |
| `server`      | no                   | Migrations, table fixes and raw `begin`/`commit`; the server runs them before any client connects.                                                                                                             |
| `byArgument`  | per call             | `classifyDbCall` decides: call, drop (answer the empty value, run nothing) or refuse.                                                                                                                          |

An entry can also carry:

- `set` and `returnsRow`: the pushed set the method's returned rows belong to (see [Row push](#row-push));
- `changed`: the set clients re-read after the method writes (see [Re-read sets](#re-read-sets));
- `empty`: what a dropped call resolves to: `undefined`, or `[]` for `addGamelogJoinLeaveBulk`, whose caller iterates the result;
- `check`: an argument check the `db` target runs (below);
- `favourites`: the local favourites table whose loader the server re-runs after a client's write;
- `forwardAsLine`: an `event` write a desktop sends as a line of its device channel instead of dropping it.

### The classing rules

- **A write keyed by an id, whose repeat changes nothing** (`UPDATE … WHERE id`, `DELETE … WHERE id`), is `user`, even when the server's own flow also reaches it: marking a notification seen, for one.
- **A row inserted with no key a second writer could match** is `event`. Every process would otherwise insert its own copy.
- **A baseline a derivation compares against is `event`, though it is keyed.** `setUserProfile` and `deleteUserProfile` hold the stored profile the `Bio` feed row is derived from (`applyUserProfileUpdate` in `src/coordinators/userCoordinator.js`). If a client could move the baseline but not write the row, a client opening a changed profile would drop the `Bio` row and still move the baseline; the server would then see no change and the bio change would never be recorded. `deleteUserProfile` has no caller in `src/**`; it is classed with its twin so a future caller cannot move the baseline from a client. `setFriendLogCurrent*` and `deleteFriendLogCurrent`, the friend-log baseline, are `event` for the same reason.
- **`addNotificationToDatabase` is `event` for every type.** Pipeline notifications are the server's (it handles every frame), game-log notifications come from the desktop's lines, and `groupChange` notifications are built by `applyGroup` with a random id (`Math.random()`), so every process applying the same group answer would insert its own copy. `recordNotificationDelivery` (fork-added) is `event` beside it.
- **The game-log writers, `addAvatarTimeSpent` and the game-log updates are `event`.** The server writes them from the desktop's lines ([device channel](device-channel.md)). One is `forwardAsLine`: `addGamelogEventToDatabase`, whose rows only the desktop can know of (the crash-relaunch row, and the photon and external-notifier events); `client-desktop/shims/database.ts` writes it to the device outbox (`client-desktop/device/forward-line.ts`) and resolves empty.
- **`addFriendLogHistory` is decided by entry type.** The table has no unique key. `Friend`, `Unfriend`, `DisplayName` and `TrustLevel` rows are derived from events every process sees: a client's call is dropped and the server writes the row. `FriendRequest`, `CancelFriendRequest`, `PendingFriendRequestDeclined` and `PendingFriendRequestImport` come from one client's click or answer and are that client's to write. Any other type is refused, so a type upstream adds fails `server/test/contract/friend-log-types.test.ts` before it fails a user.
- **`addFriendLogHistoryArray` is `user`.** Its one caller is upstream's legacy friend-log migration, which moves a pre-2021 log from `VRCX.json`; only a desktop holds that data. Its rows look like any friend-log entry, so the argument cannot tell a migration from a derivation. The friend-log-types test pins the single caller; a second one forces a decision.
- **`initUserTables` is `user` with a check.** Its argument becomes the table prefix in SQL text, which cannot be bound, so it runs only for a well-formed user id the server confirms (its signed-in user, or the user its own cookie jar answers for); otherwise it answers ok and does nothing, so a client's sign-in carries on (`resolveInitUserTables`).

### Enforcement

On the server, `server/src/rpc.ts` takes a client's `db` call through these steps:

1. `refuseDbMethod` (`server/src/http/rpc-db-policy.ts`): a name not in the manifest, an `event` method or a `server` method is refused with an error. `DB_CLIENT_METHODS` in `shared/protocol/access.ts` is derived from the manifest.
2. `checkDbArguments`: the entry's `check` refuses malformed arguments (user ids that are not user ids, `friendNumber`s or event ids that are not integers). It is the second layer behind `patches/security/parameterise-user-queries.patch`, which binds the values upstream put into SQL text, and still holds if a sync drops the patch.
3. `resolveInitUserTables` for `initUserTables`.
4. `classifyDbCall`: a by-argument call is run, dropped (reply `null` or `[]`) or refused.
5. `limitDbArguments` clamps row limits to the range upstream's settings dialog allows.
6. A `user` write runs in one transaction with the request record (`isWrappedUserWrite`, `server/src/db/user-writes.ts`); after a successful write to a favourites table, the server's favourites refresh is told (`noteFavouritesWrite`).

The client shim applies the same manifest first, so a current client never sends what the server would refuse or drop. The server's checks are what holds against any other client.

**Giving up a convenience.** A method upstream adds is not callable over RPC until it has an entry: `server/test/db-manifest.test.ts` fails on a facade method with no entry or an entry with no method, reading the facade as the server runs it, so the fork's own methods (such as `getSeenAvatarsByOwner`) are covered. One line per new method buys the guarantee that nothing is committed by the wrong process.

## Client database shim

[`client-web/shims/database-core.ts`](../../client-web/shims/database-core.ts) builds both clients' `database` as a `Proxy` driven by the manifest; `client-web/shims/database.ts` and `client-desktop/shims/database.ts` give it their RPC transport and their local overrides (`setMaxTableSize`, `setSearchTableSize`, which also keep `dbVars` current, and the desktop's `forwardAsLine` methods).

- `read`, `user`, `maintenance`: an RPC.
- `event`: no request. The call resolves to the method's empty value, still as a promise, because upstream callers chain on it. A method with a `set` tells the row router of the dropped write (`noteDropped`), which matters for the Bio alert.
- `byArgument`: the manifest's rule; a dropped call resolves empty, a refused one rejects.
- `server`: rejects with "run by the server only".
- The four table lookups (`lookupFeedDatabase`, `searchFeedDatabase`, `lookupGameLogDatabase`, `searchGameLogDatabase`) tell the row router when they start and settle, but only when their filter argument is the table's own filter array as the store holds it (`isTableFilter`, `client-web/shims/row-router-actions.ts`). The wrist feed, the dashboard widget and the location coordinator use the same methods, and their replies say nothing about what the table shows.

Tests: `server/test/link/database-core.test.ts`; scenario S3 (an `event` method called over RPC is refused).

## Row push

### On the server

[`server/src/commit/gate.ts`](../../server/src/commit/gate.ts) wraps, in place on the facade the server holds, every method whose manifest entry has a `set` with `returnsRow`, or a `changed` set. `openDatabase` (`server/src/db/database.ts`) installs it for every command that writes, the `pipeline` command included.

- **Published after commit, never on return.** The gate hands each announcement to the gateway's `afterCommit`. No gated method runs inside a call's own transaction (each is `event` or `byArgument`, and only the `user` class is wrapped in one), so it takes `afterCommit`'s other branch: the announcement runs once every statement the call's scope has issued so far has settled, and is dropped if one of them failed. Inside a transaction it would wait for the `COMMIT` and be dropped on a rollback. With no call scope, and on a direct connection (the short commands), where a statement is stored as it runs, it runs at once.
- **Only what the table stores.** A returned row is cut to its set's fields, `rowId` and the lookup `type` (`storedRow`, [`shared/protocol/row-sets.ts`](../../shared/protocol/row-sets.ts)), so nothing else the writer's object carried reaches other sessions.
- **One message for the bulk writer.** A gated method's own calls of other gated methods publish nothing (`insideGatedCall`), so `addGamelogJoinLeaveBulk` publishes its array as one `row` message. If one of its inserts fails, nothing is published, though the others were stored; device ingest runs the line again, and an insert its unique key ignores returns no row, so nothing is published twice.
- **Synchronous methods stay synchronous.** Some callers never await them; a synchronous result is announced at once, without `afterWrite`.
- **`afterWrite`** sees each asynchronous gated write's result first, in the call's own scope: the device channel uses it to record world joins written from VRChat's API (`apiRowRecorder`, `server/src/device/api-rows.ts`; `server/src/ingest/api-row-cleanup.ts` later deletes the ones a log visit replaces).
- **Beneath `feed-dedup`.** `server/src/feed-dedup.ts` is installed after the gate, so it wraps it: a near-duplicate it collapses never reaches the gate and publishes nothing. Wrapped the other way, the gate would publish whatever `feed-dedup` returns for each duplicate.

Each set names one table (`ROW_SET_TABLES`): the five feed tables and the seven game-log tables. The message schemas are in `shared/protocol/messages.ts`.

### On a client

[`shared/link/row-router.ts`](../../shared/link/row-router.ts) shows pushed rows. It imports nothing from upstream; its actions (`client-web/shims/row-router-actions.ts`) call `feedStore.addFeedEntry` for `feed.*` sets and `gameLogStore.addGameLog` for `gamelog.*`, which apply the table's filter and search themselves.

A pushed row and a table lookup's reply travel on different connections, so either can arrive first, and neither table deduplicates on insert. The router therefore keys every row by `(table, rowId)`: each table has its own id sequence, and one feed lookup returns rows of five tables. Pushed rows take their table from their set; lookup rows carry a `type` (`'GPS' AS type`, or a stored `type` or `resource_type` column) that `LOOKUP_TYPE_TABLES` maps to a table.

| Rule                                                                                                                        | Why                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| While a table's lookup is in flight, its pushes are held, and applied one task after the reply                              | Upstream's loaders assign the table straight after the awaited lookup; a push applied before that would be wiped |
| The reply's keys become the table's applied keys; a held or later push with an applied key is skipped                       | The reply may already hold the pushed row                                                                        |
| More than 200 rows for one table within a second are dropped, and the table is reloaded once it has been quiet for a second | A desktop reconnecting with a backlog commits thousands of rows in seconds                                       |
| More than 5,000 applied keys since the last lookup reloads the table                                                        | Bounds the memory                                                                                                |

**Reloading a table** goes through `client-web/shims/table-reload.ts`, never upstream's `feedTableLookup` or `gameLogTableLookup`: those first write the table's filter settings, so calling them from the router would publish config writes nobody made. The reload copies the loaders' read half (the same store state, database method, arguments and handling of the reply). `server/test/contract/router-reload.test.ts` compares it with the two loaders and fails when upstream changes them. The resync uses the same reload ([sync channel](sync-channel.md)).

**The Bio alert comes from the pushed row.** Every other feed alert is raised by each client's own comparison, from its own state. A bio change is compared against the stored profile, in the shared database, and the server moves that baseline when it commits the `Bio` row. The server applies a client-fetched profile after it has answered the client (`setImmediate` in `server/src/ingest/rest-observer.ts`), so the two race: if the server's write lands first, the client's own `applyPublicProfile` finds no change and raises nothing; if the client compares first, it raises the alert itself and its own write is dropped. So for a `feed.bio` row the router also calls `notificationStore.queueFeedNoty` and `sharedFeedStore.addEntry`, unless the client derived the same change itself: the shim records each dropped write by set and user for 60 seconds (`noteDropped`), and a recorded drop with the same `bio` means the client already raised the alert. The alert still passes through `playNoty`, so the Bio filter and the resync mute apply.

The router counts pushed feed rows for which the client had dropped no write of its own, logs the count once a minute when it is not zero, and exposes it in `debugState()`. A steady count means clients are seeing rows they did not derive, which would show as rows without an alert.

Tests: `server/test/commit-gate.test.ts`, `commit-gate-api-rows.test.ts`, `server/test/link/row-router.test.ts`, `table-reload.test.ts`; `server/test/contract/row-router.test.ts` (every row-returning writer has a set, every lookup `type` upstream produces maps to a table, every set has a route); scenarios S1, S2, S15.

## Re-read sets

Some changes cannot travel as rows. The gate publishes `{t: 'changed', set, by}` for them, through the same `afterCommit`.

| Set              | Published when                                                                                                                                                             | A client then                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `friendLog`      | `addFriendLogHistory` writes, from either side                                                                                                                             | runs `friendStore.initFriendLogHistoryTable`, which only reads |
| `gamelog`        | `updateGamelogLocationTimeToDatabase` (by `created_at`) or `updateGamelogVideoPlayName` (by id) changes a row, or the server replaces an API world join (`publishChanged`) | reloads the game-log table                                     |
| `tempAutoAccept` | the temporary auto-accept list changes (published by its own module)                                                                                                       | reloads the list                                               |

The friend log is not pushed as rows because upstream adds the entry to its table before the write and whatever the write returns (`src/coordinators/friendRelationshipCoordinator.js`), so a pushed row would show twice. A game-log update targets an existing row (by its `created_at`, or by id), and no upstream action applies that to a table from outside.

For `friendLog` and `gamelog`, `server/src/commit/changed.ts` sends at most one message per set per second (`tempAutoAccept` is published straight to the hub by its module): the first change of a quiet set goes out at once, and the changes within the following second are merged into one message at its end. `by` names the client that caused the change; a client ignores a `changed` it caused, so a merged message keeps `by` only when every change it stands for came from that one client, and is `null` otherwise.

A client waits 2 seconds before it re-reads (one timer per set), so its own derivation runs first and the re-read replaces its local entry with the stored row. A client that derives later than that shows the entry twice until the next load; this is display only.

Tests: `server/test/commit-gate.test.ts`; scenario S16 (a new friend).

## REST observation

Every VRChat answer passes through the server's `WebApi` shim (`server/src/shims/webapi.ts`), whoever asked. [`server/src/ingest/rest-observer.ts`](../../server/src/ingest/rest-observer.ts) classifies each one and does two things with it.

**Only VRChat's own answers count.** An answer is classified only if every hop of the request stayed on the VRChat API origin and its status is 2xx; a client can send a request to any host, and a planted "user" must not reach every process. It is then classified by method, route and query, in the `ROUTES` table: hidden friend requests come from the same path as notifications and differ only by `type=friendRequest&hidden=true`. Routes about the signed-in user (`me`) are taken only when the path's id is that user's: another user's group list carries their `isRepresenting`, which `applyGroup` would write onto the current user's membership.

The kinds are `user` (one user, a friends page, search results), `currentUser` (a fetch, or the answer to a save, tag change or avatar select), `publicProfile`, `group`, `groupList`, `notification`, `hiddenFriendRequest`, `notificationV2` and `groupInstances`.

**Apply.** When a client made the request, the server applies the answer to its own stores with the upstream function the client applies it with ([`rest-apply.ts`](../../server/src/ingest/rest-apply.ts)), reproducing what the call site does first (the `$lastFetch` stamp, `type: 'ignoredFriendRequest'` for hidden requests, `logPendingFriendRequestImport`). The server then derives and commits whatever follows: a status row, a `Bio` row, a `groupChange` notification. The apply runs after the client's reply, as the server, in a database scope of its own, so its rows and requests are the server's and not part of the client's call. A `currentUser` answer is applied only when it is the server's signed-in user. A notification goes through `handleNotification`, never `handlePipelineNotification`, which can send replies. When the server's own call shared the same request (below), upstream's code applies the answer already and the observer does not apply it again. The server's own answers are never applied here: upstream's code did that.

**Publish.** Every classified answer with at least one item, but a `favourites` answer, is published as one `observed` message: `by` the client that fetched it, which ignores it, or `null` for the server's own fetch, which every client applies. So what the server's polling learns (the group instances only its loop fetches, for one) reaches every client.

**Catch-up is tagged.** After the server's pipeline reconnects, or it signs in again after its session ended, upstream refetches notifications and friends. Every client missed the same frames, so applying those answers normally would raise the same burst of alerts on every device, in VR included. The work is marked with `runAsCatchUp` ([`catch-up-scope.ts`](../../server/src/ingest/catch-up-scope.ts); the pipeline socket's `onopen` in `server/src/globals.ts`, and `asCatchUp` in `server/src/session.ts`), the mark follows the requests it starts through `AsyncLocalStorage` for at most 2 minutes, and their `observed` messages carry `catchUp: true`.

**Shared requests.** Identical `GET`s in flight at the same moment, the server's own included, share one request (`sharedRequestKey` in `server/src/shims/webapi.ts`): several clients resyncing together cost one fetch per page. There is no time-based cache, so an answer is never stale after a write.

**Favourites** are not observed as objects. They change the server's behaviour (auto-accept reads the local favourite friends), so [`server/src/ingest/favourites-refresh.ts`](../../server/src/ingest/favourites-refresh.ts) re-runs the matching loader after a client's write to a local favourites table, and `refreshFavorites` after a client's successful `POST favorites`, `DELETE favorites/{id}`, or `PUT`/`DELETE favorite/group/…`. Each re-run waits until changes have stopped for 2 seconds.

### Applying `observed` on a client

[`shared/link/observed.ts`](../../shared/link/observed.ts) applies a message with the functions the client shims supply, under four rules:

- **Only while signed in**, and a `currentUser` only when its id is the signed-in user's. On a client at the Login page or the 2FA prompt, `applyCurrentUser` takes its first-login branch and would half sign in the client from the server's 5-minute poll.
- **The server's writes are not repeated.** A notification's writes (`addNotificationToDatabase`, `recordNotificationDelivery`) are `event`, so the shim drops them. Hidden friend requests skip `logPendingFriendRequestImport`, whose friend-log row the server wrote.
- **Catch-up is applied muted**: the client sets the resync mute (`patches/fork-hooks/resync-alert-mute.patch`) until the last muted apply settles. Rows still arrive and tables still update.
- **A message about this client's own request is ignored**: it applied the answer itself.

The mute works only while every alert passes through `playNoty` and `playNotyAlarm`. `server/test/contract/alert-sinks.test.ts` fails on an alarm, window flash, speech or overlay call outside them.

**The contract.** `server/test/contract/rest-observation.test.ts` finds every call of an `apply…` function (and the handlers the server applies with) in `src/**` with a parser, and each must be observed (with its argument as written, so a changed call site fails), exempt with a reason (pipeline handlers, locally built partial objects, the fork's user cache, the saved group list at sign-in) or not observed by name (functions that produce no row and drive no server behaviour, such as `applyWorld`, and appearance functions). It fails closed. Add a kind in `ROUTES`, `itemsOf`, `rest-apply.ts`, `observed.ts` and the `Observed` schema together.

Tests: `server/test/rest-observer.test.ts`, `favourites-refresh.test.ts`, `server/test/link/observed.test.ts`; scenarios S4, S38 (a bio change opened in a client is recorded once), S39 (a group change a client finds first gives one `groupChange` row, from the server), S40 (a signed-out client stays signed out), S41 (a server pipeline reconnect raises no alert in any client).

## Relay policy

Every type of pipeline frame has one policy in [`shared/protocol/relay-policy.ts`](../../shared/protocol/relay-policy.ts):

- **raw**: relayed as `vrc`; each client runs upstream's handler on it, through the stand-in socket.
- **derived**: handled on the server, which publishes a message of its own. Only `notification` is derived.

Both lists are written out; there is no "everything else". `server/test/contract/relay-policy.test.ts` reads the `case` labels of `handlePipeline` in `src/services/websocket.js` and fails on a label in neither list, a listed type that is gone, or no labels found. At run time `server/src/sync/pipeline-tap.ts` relays a type it does not know as raw and logs it once, so a new type is never silently lost.

A raw type's handler runs in every process. That is harmless for state, but some handlers act: `content-refresh` with a created print reaches the old-print clean-up, which the [hook below](#old-print-clean-up) keeps on the server.

## Automatic actions

No client sends a `POST`, `PUT` or `DELETE` to VRChat that nobody clicked for; the server alone acts for the user. Automatic `GET`s (a friend's status after a friend-add, an avatar for the history, a stale public profile, an instance to name a world in an invite) still run in every process that reaches them: they change nothing at VRChat, shared requests merge concurrent ones, and observation makes their answers the server's too.

`server/test/contract/automatic-requests.test.ts` guards this statically: from every `handlePipeline` case a client runs, every observed apply function and the functions a notice calls, it follows calls by name through `src/**` and fails on any non-`GET` request it reaches, except inside the functions on its server-only list (`tryDeleteOldPrints`). Scenario S14 checks it at run time: every non-`GET` at the fake VRChat that no scripted click caused must come from the server.

### Automatic replies

Pipeline `notification` is the one type with replies attached: `handlePipelineNotification` sends the auto-accept of an invite request or the auto-decline of a friend request. [`server/src/sync/notification-relay.ts`](../../server/src/sync/notification-relay.ts) wraps the server's store action in place (`websocket.js` calls it through the store object, so no patch is needed): it runs upstream's handler, then publishes `{t: 'notification', json}`. Clients pass it to `handleNotification` alone (`applyServerNotification`), never to the pipeline handler. Without a game-log location upstream falls back to the API location, so the server has what the replies need. Scenario S5 checks that one reply is sent with two clients connected.

### Old-print clean-up

`tryDeleteOldPrints` (`src/stores/gallery.js`) deletes the oldest prints when the account is near its limit and the setting is on, at sign-in and on every created-print frame; if every process ran it, each delete after the first would fail with a 404. It runs on the server only ([decision 0005](../decisions/0005-old-print-clean-up-on-the-server.md)). `patches/fork-hooks/old-print-cleanup-on-server.patch` returns early in a server-attached client (`overlay/src/shared/utils/serverAttached.js`: the web client, or a desktop in headless mode, read at call time because `LINUX` is true in both desktop modes). The return sits after the function's two refreshes, because they are upstream's only print-table refresh on a created-print frame; an earlier return would leave an open Gallery tab stale. The server's "Old print automatically deleted" notice makes each client refresh its print table again.

### Temporary auto-accept list

Only the server answers invite requests, so it holds the list ([decision 0018](../decisions/0018-temporary-auto-accept-list-on-the-server.md)). [`server/src/features/temp-auto-accept.ts`](../../server/src/features/temp-auto-accept.ts) keeps it in the server-only config key `VRCXHeadless_TempAutoAccept` (`{enabled, userIds, enabledAt}`), drives the fork module's refs (`src/shared/utils/tempAutoAccept.js`) that `handlePipelineNotification` reads, and serves the `tempAutoAccept` RPC target (`get`, `setEnabled`, `setUserIds`). The list survives server restarts and switches itself off `VRCXHeadless_tempAutoAcceptHours` after it was turned on (a shared setting, 12 by default, 1 to 72). The end is checked before every answer, before every automatic reply (`settleNow`, called by the notification relay), and at least once a minute, so a late timer after a suspended host cannot leave it on. Changes run one at a time against the state as it is when their turn comes, and each that alters the list publishes `changed: tempAutoAccept`.

On clients, `client-web/shims/temp-auto-accept-core.ts` replaces the module with the same exports over the RPC target: it reloads on connect and on another client's `changed`, applies only the reply to its latest request, and reloads after a failed change. The desktop picks it in headless mode and keeps the overlay module, with its main-process list, in local mode (`temp-auto-accept-dispatch.ts`). `server/test/contract/temp-auto-accept-shim.test.ts` checks the exports match.

### Notices

Upstream raises a toast in the same code that acts, so once only the server acts, the toast would fire only on the server. [`server/src/commit/notices.ts`](../../server/src/commit/notices.ts) publishes `notice` messages for:

- the toasts matched by [`shared/protocol/relayed-toasts.ts`](../../shared/protocol/relayed-toasts.ts): "Auto invite sent to …", "Auto declined friend request from …", "Status automatically changed to …" and "Old print automatically deleted: …", handed over by the server's toast stand-in (`server/src/shims/toast.ts`). Upstream's texts are fixed English strings, so a client shows exactly what it would have shown; `server/test/contract/relayed-toasts.test.ts` fails when one no longer matches;
- the inventory-bundle and free-store dialogs. Their checks run every 3 hours only in the server's loop, and open a dialog rather than a toast. The server watches the two dialogs' state and publishes each item the first time it appears (up to 500 per notice); a client adds the items its own dialog does not hold and shows it.

A client's own settings watcher also runs these checks when the person turns the setting on, since the setting applies live; its `GET` shares the server's request while both are in flight, and the dialog merges by id, so nothing shows twice. Other server toasts, such as API errors from its polling, stay in the server log.

Tests: `server/test/notices.test.ts`, `server/test/sync/notification-relay.test.ts`, `server/test/temp-auto-accept.test.ts`, `server/test/temp-auto-accept-client-shim.test.ts`.

## Config keys only the server writes

Some keys mark one-shot set-up or hold a derivation's baseline. A client that signed in first could otherwise mark work done that the server never did. `shared/protocol/access.ts` lists them, and the `config` target answers a client's write ok, with the key's version, and stores nothing (`checkConfigWrite` returns `ignore`, `server/src/rpc-access.ts`); clients still read them, and the client config shim does not cache a value the server never stored:

| Keys                                                             | Why only the server                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `friendLogInit_<userId>`                                         | Set once the friend-log baseline is built                                              |
| `VRCX_lastStoreTime_<userId>`                                    | Marks the friend order applied                                                         |
| `VRCX_friendNumber_<userId>`                                     | The friend-order counter; a stale client's increment could give two friends one number |
| `VRCX_currentUserGroups_<userId>`                                | The saved group list the server's `groupChange` derivation starts from at sign-in      |
| `isGameNoVR`, `VRCX_lastGameSessionMs`, `VRCX_lastGameOfflineAt` | Written by the server from the desktop's device channel, at the desktop's times        |
| `VRCX_databaseVersion`, `enablePrimaryPassword`                  | A client-side migration, and a primary password the server cannot prompt for           |

For the server to have done this set-up first, the sync hub accepts a client's connection only once the server has signed in with the friends list loaded at least once, and while it still is (`accountReady`, `server/src/session.ts`); until then the upgrade is answered 503 with `Retry-After`.

Keys a client may neither read nor write (secrets, the temporary auto-accept list) and the redaction of `savedCredentials` are in [access control](access-control.md).

## Settings

Settings stores cannot be re-read: their initialisers are private. A setter assigns a ref and then writes its config key (`setTablePageSizes` writes two, and `setEnablePrimaryPassword` none), and that write already reaches the server over the `config` RPC. So a setting changes as an ordinary config write, applied from the write itself through a table ([decision 0017](../decisions/0017-settings-key-table.md)). There is no settings RPC and no `$patch` of store state.

### The key table

[`shared/protocol/settings-keys.ts`](../../shared/protocol/settings-keys.ts) has one row per settings key, built from upstream's initialisers: the store, the fields the initialiser assigns from the key (one ref, or a field set assigned together, such as `VRCX_sidebarSortMethods` feeding `sidebarSortMethods` and `sidebarSortMethod1` to `3`), or a named apply function where the initialiser does more than assign (a migration, a merge, a clamp, a reset); the getter and default it reads with; the value type; the setter's effect; and the flags `wholeValue`, `resetAtStart`, `clientReload` and a JSON `shape`. The table also covers fields outside the settings stores that drive the server's work (`VRCX_clearVRCXCacheFrequency`, `VRCX_maxTableSize_v2`, `VRCX_searchLimit`, the photon options, the avatar provider list, the fork's tray-dot rules and auto-accept hours). [`shared/settings/apply.ts`](../../shared/settings/apply.ts) does the assignment for both sides, from upstream's helpers passed in, so it imports nothing from upstream.

Every other stored key is on the exclusion list with its reason (`VRCXStorage`-backed and view state), or on `SETTINGS_NEEDS_RESTART`: `VRCX_enableCustomEndpoint`, which the auth store reads once at init and which is not safe to change under a live session. A key not in the table changes no store field anywhere.

`server/test/contract/settings-table.test.ts` compares the table with upstream's initialisers (keys, getters, defaults, fields, and each apply function with the initialiser's lines), so a new setting, default or field fails at the next sync. `server/test/contract/settings-watchers.test.ts` lists every `watch` on a settings store with its decision: `sidebarSortMethods` rebuilds the sorted friends (local work), the inventory and free-store toggles run their checks on the server (results reach clients as notices), and the tray-dot rules act only on a client (the ui store is aliased on the server).

### On the server

`installConfigVersions` ([`server/src/db/config-versions.ts`](../../server/src/db/config-versions.ts)) wraps the server's `configRepository` setters and `remove`, for every caller, the server's own stores included:

- A write whose stored string equals the stored value (a `remove` of a missing key included) stores nothing, raises nothing and publishes nothing. Upstream rewrites unchanged values often (every client start rewrites `VRCX_tablePageSize`), and a raised but unpublished version would make every other client's next write look stale.
- Any other write stores the value and raises the key's version in the fork table `config_version`, in one transaction. A client's write over RPC already runs in a transaction with its request record, which the write joins.
- Once that transaction commits, the `config` message is published, and a client's write is applied to the server's stores (`applyCommittedSetting`, [`server/src/commit/settings-apply.ts`](../../server/src/commit/settings-apply.ts)). The apply is started in the same turn but runs a microtask later and may await, so the message can leave before the server's stores hold the value. Both follow the commit, so no client is told of a value that is then rolled back; an apply that fails is logged at `warn` and leaves the stored value in place, with the server's stores behind it until the next start. The RPC reply waits for the apply. The server's own writes are not applied: its stores made them.

`settings-apply.ts` parses the stored string with the row's rule, assigns the fields, and runs the row's effect where it is the server's work (`SERVER_EFFECTS`: rescheduling the cache clear, `updateLocalFavoriteFriends`, the table limits, `saveDiscordOption`). `EFFECTS_NOT_ON_SERVER` names every other effect and why: native calls belong to the desktop that made the change, page restyles to clients. The auto-accept hours reach the list through a `watch` on the field (`server/src/cli.ts`).

### Publishing

`configMessage` (`server/src/config-sync.ts`) builds the `config` message from the stored string through the same read function that answers a client's read, so it carries exactly what a client could read:

- A client's write is published for any key a client may write; `by` lets the writer skip its own.
- A write the server makes itself is published only for a key on `PUBLISH_ALLOW_LIST`: the table's keys and `PUBLISHED_SERVER_KEYS` (the game state, the friend numbering, its checks' bookkeeping). `VRCX_branch` and `VRCX_lastVRCXVersion` differ between processes and stay off it.
- Server-only keys and `VRCX_currentUserGroups_*` are never published. `savedCredentials` is published without its value, so clients re-read the redacted copy.
- A value over 64 KiB is left out, and the client fetches it when read.

`server/test/contract/config-keys.test.ts` fails on a key the server writes whose fate (server-only, server-written, published, or deliberately kept) nobody decided.

### Versions and whole-value keys

Every read reply carries `{value, version}`; a write reply carries `{version}`, a `config` message the version and usually the value, and a snapshot entry `{value, version}`, `{version}` or `{removed, version}`. So a client holds a version for every key it has read; the client shim keeps it beside the cached value and returns only the value, so `configRepository`'s signatures do not change.

Some keys hold one JSON document a person edits as a whole: the rows marked `wholeValue` (the auto-accept and Auto Change Status lists, the favourite-group selections, the shared feed filters, the tray-dot rules, the chatbox blacklists, the avatar provider list). Two clients editing stale copies would each silently overwrite the other. So a client's write of one carries `base`, the version it was based on, and `checkBase` refuses it with `staleBase` when `base` is missing or older than the stored version, inside the write's transaction, unless it stores the value already stored. The reply carries the current value and version; the client shim puts them in its cache and hands them to `handleStaleBase` (`client-web/shims/config-sync.ts`), which applies and shows the current value, so the person sees the other change and can redo theirs. Other keys are single values; the last write wins.

`VRCX_trustColor` is one JSON document but not `wholeValue`: upstream's appearance initialiser resets it to the defaults at every start, in every process, so a version would protect a value that does not survive a restart. Its row is marked `resetAtStart`, and the settings-table test fails if upstream stops resetting it.

### Validation

`checkConfigValue` (`server/src/rpc-access.ts`) refuses a client's write whose JSON value, as an object or as a string holding one, names `__proto__`, `constructor` or `prototype` within 64 levels of nesting, and a table key's write whose stored string does not read as the row's type or `shape`. The type is judged from the stored string, not the setter: several numbers are written with `setString`.

### On other clients

A `config` message reaches `handleConfigFrame` (`client-web/shims/config-sync.ts`). The cache applies it only when its version is newer than the one held. Then:

- a key with a registered live setting uses it;
- a table key is applied live by [`client-web/shims/settings-live.ts`](../../client-web/shims/settings-live.ts): parsed and assigned with `shared/settings/apply.ts`, with this client's writes of that key muted (`withConfigWritesMuted`) so nothing echoes back, then the row's client effect where it changes only this page (`CLIENT_EFFECTS`). Effects that act on the machine (start-up registration, the app launcher, Discord, the overlay, the tray) are not run for a change made elsewhere; `EFFECTS_NOT_ON_CLIENT` gives each reason, and the start-up registrations follow at that desktop's next start, when upstream's initialisers apply the stored setting;
- a row marked `clientReload` (theme, language, table density, trust colours, status indicators, fonts) restyles the whole page, which cannot be done from outside, so it shows the reload prompt;
- any other key refreshes the cache silently. The server's own data keys never prompt.

The settings snapshot a client takes at connect and after a resync, and the config cache's version rule, are in the [sync channel](sync-channel.md).

Tests: `server/test/config-versions.test.ts`, `settings-apply.test.ts`, `settings-live.test.ts`; scenario S6 (a setting that drives server behaviour, changed in a client), S34 (stale whole-value writes are refused and the database equals the server's store); `server/test/scenarios/settings-startup-writes.integration.test.ts` (a client's start sends only the listed init-time writes).

## `feed-dedup`

`server/src/feed-dedup.ts` wraps the five feed writers, `addFriendLogHistory` and `addNotificationToDatabase` for `groupChange`, above the gate. Clients do not send these writes, but the server can derive one event twice: from a pipeline frame and from an answer a client fetched, or from its own poll and a client's fetch of the same group. The tables' keys cannot catch it: the feed and friend-log tables have no unique key but `id`, and a `groupChange` notification carries its own random id. The check matches by content, from memory: a recent write by the same caller within 10 seconds, or the oldest write in the last 30 minutes with the same content that this caller has not already been matched to. A collapsed duplicate is never written or published; a feed writer's duplicate returns its own entry with the first row's `rowId`, the friend log's and a `groupChange`'s returns nothing. Its memory starts empty at each start. Tests: `server/test/feed-dedup.test.ts`.

## Changing it

| To                                     | Change                                                                                                                                                                                                                    | Guarded by                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Class a new upstream `database` method | its entry in `shared/protocol/db-manifest.ts`                                                                                                                                                                             | `server/test/db-manifest.test.ts`, `rpc-client-calls.test.ts`                |
| Push a new row-returning writer        | `set` and `returnsRow` in the manifest; the set in `messages.ts`, `ROW_SET_TABLES` and `ROW_SET_FIELDS`; any new lookup `type` in `LOOKUP_TYPE_TABLES`                                                                    | `server/test/contract/row-router.test.ts`                                    |
| Follow a new VRChat answer             | `ROUTES` and `itemsOf` in `rest-observer.ts`, `rest-apply.ts`, `shared/link/observed.ts`, the `Observed` schema                                                                                                           | `server/test/contract/rest-observation.test.ts`                              |
| Decide a new pipeline type             | `shared/protocol/relay-policy.ts`                                                                                                                                                                                         | `server/test/contract/relay-policy.test.ts`                                  |
| Relay a new server toast               | `shared/protocol/relayed-toasts.ts`                                                                                                                                                                                       | `server/test/contract/relayed-toasts.test.ts`                                |
| Add or change a setting                | its row in `shared/protocol/settings-keys.ts`; an apply function in `shared/settings/apply.ts`; its effect in `settings-apply.ts` or `settings-live.ts`, or its reason in `EFFECTS_NOT_ON_SERVER`/`EFFECTS_NOT_ON_CLIENT` | `settings-table.test.ts`, `settings-watchers.test.ts`, `config-keys.test.ts` |
| Keep a config key from clients' writes | `SERVER_WRITTEN_CONFIG_PREFIXES`, `SERVER_WRITTEN_GAME_STATE_KEYS` or `IGNORED_CONFIG_WRITE_KEYS` in `shared/protocol/access.ts`                                                                                          | `config-keys.test.ts`                                                        |

The property test `server/test/scenarios/properties/single-committer.integration.test.ts` runs two servers on the same friends' changes and desktop lines, one with no client and one with clients fetching, reconnecting and interleaving at random, and checks both commit the same rows. The scenarios S1 to S6, S14 to S16, S34 and S38 to S41 are in `server/test/scenarios/gate.integration.test.ts`; [testing](testing.md) maps them all.
