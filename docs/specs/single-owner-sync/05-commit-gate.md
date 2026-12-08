# 05. Commit gate

Part of the [single-owner sync spec](README.md). This document specifies how client writes of derived rows are stopped, how committed rows reach clients, how the server learns what clients fetch, and how automatic replies and settings move to the server.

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

A fork-owned table gives every method of the `database` facade one class.

| Class | A client may call it over RPC | On the server |
|---|---|---|
| `read` | yes | runs; a size argument can be clamped |
| `user` | yes | runs; publishes `changed` for its set where one is listed |
| `event` | no | runs; a returned row is published as `row`, other writes as `changed` where listed |
| `maintenance` | yes | runs off the event loop ([07](07-database-worker.md)) |
| `server` | no | runs: migrations and table set-up |

The starting classification is in [appendix A](appendix-a-database-methods.md).

**Enforcement.**

- The RPC `db` target accepts only names in the manifest and refuses `event` and `server` methods from a client. An old client fails loudly.
- A test compares the manifest with the facade's own method list. A method upstream adds is unclassified, and the test fails until someone classifies it.

This gives up one convenience: a new upstream method no longer works over RPC automatically. One line per new method buys a guarantee that nothing is written by the wrong process.

**Classifying a method with two kinds of caller.** Some writes are reached both from an event and from a click (for example marking a notification seen). The rule:

- If the write is keyed by an id and repeating it changes nothing (`UPDATE … WHERE id`, `DELETE … WHERE id`), the class is `user`. The server's own event path and a client's click can both run it.
- If the write inserts a row with no unique key, one class cannot fit both callers, and the manifest decides by argument. There is one such method, `addFriendLogHistory`. Appendix A gives its rule.

**Writers a log line can reach change class in phase 4.** Until the server ingests log lines ([06](06-device-channel.md)), the desktop is the only process that can compute those rows. In phase 3 the game-log writers, `addAvatarTimeSpent`, and the two notification writers a log line reaches (`recordNotificationDelivery`, fork-added, and `addNotificationToDatabase`; `src/stores/notification/index.js:275-318`) are `user`. Phase 4 makes them `event` in the same release that turns server ingestion on.

## 2. Client database shim

`client-web/shims/database.js` and `client-desktop/shims/database.js` become one module driven by the manifest.

- `read`, `user`, `maintenance`: an RPC, as now.
- `event`: no request. The shim returns a promise that resolves to the method's empty value: `undefined` for single inserts, `[]` for `addGamelogJoinLeaveBulk`, whose caller iterates the result (`src/coordinators/locationCoordinator.js:157-160`). It must be a promise, as it is today: some callers chain on it (`src/stores/notification/index.js:285-294`).
- `server`: no request. The call rejects with a clear error. A client never reaches these in normal use, because the server has migrated the database before any client connects.
- `onceForRow` and the `pipelineOnlyWrites` list are removed.

## 3. Row push

### 3.1 On the server

The gate wraps each `event` method on the facade object the server holds, the way `feed-dedup.js` wraps five methods today. When the original returns a row, the gate publishes `{t: 'row', set, rows}`.

| Set | Methods |
|---|---|
| `feed.gps`, `feed.status`, `feed.bio`, `feed.avatar`, `feed.onlineOffline` | the five feed writers |
| `gamelog.location`, `gamelog.joinLeave`, `gamelog.portalSpawn`, `gamelog.videoPlay`, `gamelog.resourceLoad`, `gamelog.event`, `gamelog.external` | the game-log writers, including the bulk one |

### 3.2 On a client

One module, the row router, maps a set to the upstream action that adds a row to the UI.

| Set | Client action |
|---|---|
| `feed.*` | `feedStore.addFeedEntry(row)` (`src/stores/feed.js:181`) |
| `gamelog.*` | `gameLogStore.addGameLog(row)` (`src/stores/gameLog/index.js:422`) |

Both actions already apply the table's filter and search before inserting. Web clients gain a live Game Log from this.

A test checks that every `event` method that returns a row has a set and a router entry.

### 3.3 Pushes against table lookups

A pushed row and the reply to a table lookup travel on different connections, so they can arrive in either order. Without care, a row could appear twice or be wiped by a lookup result that predates it. Neither table deduplicates on insert (`src/stores/gameLog/index.js:188`).

- While a lookup for a table is in flight (`lookupFeedDatabase`, `searchFeedDatabase`, `lookupGameLogDatabase`, `searchGameLogDatabase`), the router holds that table's `row` messages. The shim makes the request, so it knows when one is in flight.
- One task after the reply, the router applies the held rows.
- The router skips a row whose `rowId` was in the last lookup reply or has already been applied. Lookup rows and pushed rows both carry `rowId` (`src/services/database/feed.js:349`, `src/services/database/gameLog.js:13`).

Both upstream loaders assign the table straight after the awaited lookup (`src/stores/feed.js:144-177`, `src/stores/gameLog/index.js` `gameLogTableLookup`), which is why one task is enough.

### 3.4 Bursts

When a device reconnects with a backlog, thousands of rows can be committed in a few seconds. If more than 200 rows for one table arrive within a second, the router drops them and runs that table's loader once.

## 4. Sets that are re-read

Some changes cannot be pushed as rows. The server publishes `{t: 'changed', set}` and each client runs the set's loader after a 2-second pause.

| Set | Published when | Client loader | Why not a row push |
|---|---|---|---|
| `friendLog` | a friend-log row is written | `friendStore.initFriendLogHistoryTable` (`src/stores/friend.js:943`) | Upstream adds the entry to its table before the write and whatever the write returns (`src/coordinators/friendRelationshipCoordinator.js:224`, `:284`, `:324`, `:449`). A pushed row would show twice. |
| `gamelog` | a video row's title is filled in | `gameLogStore.gameLogTableLookup` | The update targets a row by id; no upstream action applies it to a table from outside. |
| `tempAutoAccept` | the temporary auto-accept list changes | the client shim's cache | §7 |

The pause lets the client's own derivation run first, so the loader replaces the client's local entry with the stored row. If the client derives later than that, it shows the entry twice until the next load. This is display only and rare.

The server coalesces `changed` for a set to one message per second.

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

`WebApiShim.#observe` already sees every response body (`server/src/shims/webapi.js:300-304`). It gains two duties.

### 5.1 Apply

When the request came from a client and the response is one upstream would apply, the server applies it to its own stores with upstream's exported `applyUser` or `applyCurrentUser` (`src/coordinators/userCoordinator.js:168`, `:792`). The server's own requests already do this through upstream's code. The server then derives the feed row, if there is one, and commits it.

This is what makes [02](02-model.md) §5's property true: the server has seen everything a client has.

It adds no new kind of row. Today the same fetch makes the client derive and write the row itself.

### 5.2 Publish

The objects are sent to every other client as one `observed` message per response. Each applies them with the same function. Applying the same object twice produces no difference.

| Response | `kind` | Applied with |
|---|---|---|
| one user (`src/api/user.ts:56`) | `user` | `applyUser` |
| a friends-list page (`src/api/friend.ts:59`) | `user` | `applyUser`, per element |
| user search results (`src/stores/search.js:81`) | `user` | `applyUser`, per element |
| the current user, from a fetch or after a save (`src/api/user.ts:84`, `:98`, `:130`; `src/api/avatar.ts:110`, `:134`; `src/coordinators/authCoordinator.js:63`) | `currentUser` | `applyCurrentUser` |
| a user's group instances | `groupInstances` | the existing group-instance handler |

This table is the list of places where upstream passes a response to `applyUser` or `applyCurrentUser`. A contract test scans `src/api/**` and `src/stores/search.js` for those calls and fails if one has no entry.

This replaces `server/src/group-instance-relay.js` and removes cause 1 of the Refresh burst: what the server's poll learns, every client learns.

### 5.3 Shared requests

The proxy shares one upstream request between identical `GET`s that are in flight at the same moment. Several clients resyncing together then cost one fetch per page.

There is no time-based cache. A cached answer could be stale after a write, and it is not needed: when the desktop looks up an unknown player, the response passes through the proxy and §5.1 puts the user in the server's cache before the server processes the same log line ([06](06-device-channel.md) §4).

## 6. Relay policy

Each pipeline event type has one policy.

| Policy | Meaning | Types |
|---|---|---|
| raw | sent as `vrc`; the client runs upstream's handler | every type not listed below |
| derived | the server sends its own message; the client applies it with a named upstream function | `notification` |

A test reads the `case` labels out of `handlePipeline` in `src/services/websocket.js` and fails if a type has no policy. A new upstream event type is then a failing test at the next sync instead of a silent gap.

## 7. Automatic replies

Pipeline `notification` is the one type with replies attached (`src/services/websocket.js:213-222`).

- The server keeps upstream's behaviour: `handleNotification`, then `handlePipelineNotification`, which sends the auto-accept or auto-decline.
- Clients receive a `notification` message and call `notificationStore.handleNotification` only. They never reach `handlePipelineNotification`.

The server has the information it needs in phase 3: without a game-log location, upstream falls back to the API location (`src/stores/notification/index.js:384-394`). From phase 4 it has the real one.

**The temporary auto-accept list** (`src/shared/utils/tempAutoAccept.js`, fork-added) is kept per app today. The desktop's main process keeps it in a file tied to the system's boot time, and a browser keeps it in `sessionStorage`. The server's copy is always empty, so only the app that turned it on answers requests. It survives an app restart or update but not a system restart.

From phase 3 clients no longer answer requests (above), so the list moves to the server, and the server's copy becomes the one `handlePipelineNotification` reads. On clients the module is aliased to a shim with the same exports that reads and changes the server's list over RPC and refreshes on `changed`. How long the list lasts on a server that runs for weeks is decision D4 in [10](10-delivery-plan.md) §8.

**Toasts for what the server did on the user's behalf.** Upstream raises these in the same code that sends the request:

| Toast | Source |
|---|---|
| "Auto invite sent to …" | `src/stores/notification/index.js:459-463` |
| "Auto declined friend request from …" | `src/stores/notification/index.js:489-493` |
| "Status automatically changed to …" | `src/coordinators/userCoordinator.js:1164-1168` |

Once only the server sends the request, the toast fires only on the server, which has no screen. So the server's toast stand-in (`server/src/shims/toast.js`) publishes these three as a `notice` message, and each client shows it with the same text. The texts are fixed English strings in upstream, so the client shows exactly what it shows today. A contract test checks that each pattern still matches a toast text in `src/**`, so an upstream rewording fails at the next sync.

Today the first two appear because every client sends its own request, which is the duplicate this section removes. The third never reaches a client today: Auto Change Status runs only on the server (`src/stores/updateLoop.js:115`).

Other server toasts, such as API errors from the server's own polling, stay in the server log, as now.

**One exception remains.** The old-print clean-up runs in every process at login (`src/stores/gallery.js:125`, `:582`). A second delete of the same print gets a 404. It is left as it is and listed as the allowed exception in scenario S14.

## 8. Settings

### 8.1 To the server

Settings stores cannot be re-read: their initialisers are private ([01](01-problems.md) §6). The plan sends their state instead.

- Every setting is a ref the store returns, and each setter assigns the ref and then writes the key (`src/stores/settings/general.js:217-220`, `:279-282`). So the store's `$state` is the full picture.
- A client watches its settings stores with Pinia's `$subscribe`. Pinia gives no payload for a direct assignment, so the link compares each store's state with the copy it last sent and sends the changed fields, `{store, fields}`, as an RPC. It is retried like any other write ([04](04-sync-channel.md) §10).
- The server applies them with `store.$patch(fields)`. A patch sets values, so applying it twice is harmless. Replaying a setter would not be: several setters toggle.
- Fields backed by `VRCXStorage` are machine-local and are excluded by a short list per store.
- While the link applies a remote change it does not send, so nothing echoes.
- Persistence is unchanged: the client's own `configRepository.set*` call still writes the key.

Side effects in the server's stores are limited to its inert native calls ([06](06-device-channel.md) §7).

This needs a spike before it is committed to ([09](09-tests.md) §6, SP2). The fallback is a table from settings key to store field for the keys that govern server-owned behaviour, guarded by a test.

### 8.2 Between clients

Unchanged in behaviour. A `config` message feeds today's logic in `client-web/shims/config-sync.js`: the cached value is replaced, a registered live setting is applied, and otherwise the reload prompt is shown.

State patches are not applied to other clients. Their setters have side effects a patch would skip, such as applying a theme.

### 8.3 Every config write is published

Today only a client's write over RPC is relayed (`server/src/http-server.js:853`). The hub publishes a `config` message for every write, including the server's own. The server's flows write settings too (for example `isGameNoVR`, `src/coordinators/gameCoordinator.js:39`).

## 9. What is deleted

- `server/src/feed-dedup.js` and its test.
- `onceForRow` and `pipelineOnlyWrites` in both database shims.
- `server/src/group-instance-relay.js` and the server's special case for `groupChange` notifications.
- The `vrcx-headless-config-changed` and `vrcx-headless-group-instances` frames.
