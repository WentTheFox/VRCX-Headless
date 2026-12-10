# Phase 3 plan: commit gate

Implementation plan for phase 3 of the [single-owner sync spec](../README.md). The spec says what and why; this file says how, one pull request at a time.

**Scope.** Make the server the only committer of feed, friend-log, notification and profile-baseline rows; push committed rows to clients and let a row router show them; let the server learn what clients fetch (REST observation); move automatic replies, the old-print clean-up and the temporary auto-accept list to the server and relay what it did as notices; apply settings on the server from each config write, with a version per key; delete the duplicate filters this makes unnecessary. Game-log writers stay `user` until phase 4 ([05 §1](../05-commit-gate.md#1-database-manifest)).

**Spec tasks covered** ([10 §2](../10-delivery-plan.md#phase-3-commit-gate)): 3.1, 3.2, 3.3, 3.4, 3.5 (after spike SP2), 3.6.

**Prerequisites.** All of phase 2 merged, and from earlier phases:

| Needed from                  | What this plan uses                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| phase-0a, 0.1a               | `patches/security/parameterise-user-queries.patch` (bound parameters in `getAvatarHistory`, `setFriendLogCurrentArray`, `getAllUserStats`); the `initUserTables` table-prefix rule and the RPC type checks in `server/src/rpc-db-policy.ts`; the contract scan that no method argument reaches SQL text except the table prefix |
| phase-0a, 0.1c               | `server/src/rpc-access.ts`: per-target allow-lists, server-only config keys, the one config read function, the `savedCredentials` redaction                                                                                                                                                                                     |
| phase-0a, 0.2                | `WebApiShim.#send` returns the final URL; the VRChat-host check that `#observe` applies                                                                                                                                                                                                                                         |
| phase-0b, 0.8, 0.11a-c, 0.12 | `server/src/upstream/` facades and `tsconfig.upstream-contract.json`; the fake VRChat, scripted client, headless client and scenario files S1-S44; the fail-closed parser helpers for scans                                                                                                                                     |
| phase-1, 1.1 and 1.4         | the gateway in `server/src/db/`, its per-call scope and per-write transaction, and the provisional `user` allow-list this plan replaces                                                                                                                                                                                         |
| phase-2, 2.1                 | `shared/protocol` (schemas `Row`, `Changed`, `Observed`, `Notice`, `Notification`, `Config`; `RpcRequest` with `base`; `shared/protocol/access.ts` with `DB_CLIENT_METHODS`)                                                                                                                                                    |
| phase-2, 2.2 and 2.3         | the hub's `publish(message)` in `server/src/sync/`, and `shared/link` with the actions the client seam shims inject                                                                                                                                                                                                             |
| phase-2, 2.5                 | relay policy and its test; `config` and `observed` (for `groupInstances`) messages replacing the two special frames                                                                                                                                                                                                             |
| phase-2, 2.6                 | the per-table reload and its drift test, `src/shared/utils/resyncState.js`, the `resync-alert-mute` hook and the alert-sink scan                                                                                                                                                                                                |
| phase-2, 2.7                 | request ids and `rpc_request`, with the two-step record for writes outside the gateway's transaction                                                                                                                                                                                                                            |

Names of phase-1 and phase-2 modules below follow [08 §1](../08-structure-and-tooling.md#1-layout). Where an earlier PR chose another name, use that name; the shape of the work does not change.

**Release kind.** Every PR that changes `server/src/**` is a MINOR by `server/scripts/release-plan.ts` (`classifyFile`); the spec treats phase 3 as one MINOR ([10 §1](../10-delivery-plan.md#1-shape)). The PRs are ordered so that main stays releasable after each one. The PROTOCOL constant in `shared/protocol` is raised once per released MINOR, by 0.14's rule; P3-03 is the first PR that changes the wire and carries the raise.

## Pull requests

Standard checks, run for every PR below ("standard checks" in each Done-when):

```bash
pnpm run typecheck
pnpm run lint && pnpm run format:check
pnpm run test:server
pnpm test
node scripts/check-upstream-format.mts
pnpm run vrcx:check
node scripts/coverage.mts --base=main
```

plus the `integration` workflow green for the pull-request set of [09 §2.3](../09-tests.md#23-which-scenarios-gate-a-pull-request).

A scenario "turns" when its `test.fails` marker is removed in the PR that makes it pass ([09 §2](../09-tests.md#2-scenarios)). Scenario files are the ones 0.11c added; their names are not repeated here.

---

### P3-01 Database manifest and its contract tests

**Tasks:** 3.1 (classification, method allow-list, server-written config keys). **Depends on:** phase 2.

The manifest goes in with every class decided, but the `event` refusal and the by-argument drops are not switched on here. Refusing an `event` call before the client shim stops making it would reject upstream's uncaught calls (for example `database.addNotificationToDatabase(ref)` at `vrcx/src/stores/notification/index.js:233`), and dropping `setUserProfile` or a client's `groupChange` before REST observation exists would delay those rows to the server's own poll. P3-05 switches them on.

**Changes**

- `shared/protocol/db-manifest.ts` (new). Plain data plus two pure rules; no upstream import ([08 §2](../08-structure-and-tooling.md#2-boundary-rules)).
  - `DB_MANIFEST: Record<string, DbMethodEntry>`, one entry per facade method. `DbMethodEntry` is `{ class: 'read' | 'user' | 'event' | 'maintenance' | 'server' | 'byArgument'; empty?: 'undefined' | 'emptyArray'; set?: RowSet; changed?: ChangedSet; returnsRow?: boolean }`. Starting classes: [appendix A §1](../appendix-a-database-methods.md#1-classes), with §7 and §8. Game-log writers, `addAvatarTimeSpent` and `recordNotificationDelivery` are `user`, with their `set` already named (`gamelog.*`), so phase 4 changes only the class.
  - `classifyDbCall(method, args): 'call' | 'drop' | 'refuse'`. By-argument rules: `addFriendLogHistory` by `args[0].type` ([appendix A §2](../appendix-a-database-methods.md#2-addfriendloghistory-by-entry-type): `Friend`, `Unfriend`, `DisplayName`, `TrustLevel` drop; `FriendRequest`, `CancelFriendRequest`, `PendingFriendRequestDeclined`, `PendingFriendRequestImport` call; any other type refuses); `addNotificationToDatabase` drops `type === 'groupChange'`, calls otherwise.
  - `DB_GATE_ENFORCED = false`, read by both rules' callers. While false, `event` and `drop` answer `call`. P3-05 deletes the constant.
- `shared/protocol/access.ts` (from 2.1): `DB_CLIENT_METHODS` becomes the names whose class is `read`, `user`, `maintenance`, `byArgument`, and while `DB_GATE_ENFORCED` is false, `event`.
- `server/src/rpc-db-policy.ts`: move to `server/src/http/rpc-db-policy.ts` in its own commit ([08 §1](../08-structure-and-tooling.md#1-layout)), then:
  - `refuseDbMethod(method)` becomes an allow-list: refuse a name with no manifest entry ("not in the manifest; an old client?") and every `server` entry. `SERVER_ONLY_DB_METHODS` stays only as the test's source for `tableAlter`/`tableFixes` names.
  - `limitDbArguments` and 0.1a's checks stay: the RPC type checks are the second layer behind `patches/security/parameterise-user-queries.patch`, which still holds after a sync that drops the patch, and the table-prefix rule is the only guard for the prefix, which SQLite cannot bind ([13 §4.4](../13-access-control.md#44-other-targets)). They move into the manifest ([appendix A §8](../appendix-a-database-methods.md#8-changes-from-the-third-review)): each entry that has one names it (`check?: 'initUserTables' | 'getAllUserStats' | 'setFriendLogCurrentArray' | 'getAvatarHistory'`), and the policy runs the named check before the call. The check functions stay in `rpc-db-policy.ts`, because the prefix rule needs the server's signed-in user and its own `auth/user` call; the manifest stays plain data. `setFriendLogCurrentArray` is `event`, so once P3-05 switches enforcement on a client cannot call it at all; its check covers the time until then.
  - 0.1a's contract scan is unchanged: it reads `vrcx/src/services/database/*.js`, not the manifest.
- The gateway's wrap decision (1.4, `server/src/db/`): replace the provisional allow-list of [appendix A §7.1](../appendix-a-database-methods.md#71-the-provisional-user-allow-list-task-14) with `DB_MANIFEST[method].class === 'user'`, keeping the two exclusions (maintenance; the `feed-dedup` methods until P3-12).
- `server/src/rpc-access.ts` (from 0.1c): `SERVER_WRITTEN_CONFIG_PREFIXES = ['friendloginit_', 'vrcx_laststoretime_', 'vrcx_currentusergroups_']`, matched on the lowercased key. A client write or `remove` of such a key returns ok, stores nothing, publishes nothing, and logs at debug ([05 §1.3](../05-commit-gate.md#13-config-keys-only-the-server-writes)). Reads are unchanged.
- `server/src/sync/` hub (2.2): if 2.2 did not already do it, refuse a connect with 503 and `Retry-After` until the server's own sign-in has run `initFriendLog` or `getFriendLog` and `tryApplyFriendOrder` for the account ([04 §4](../04-sync-channel.md#4-connect-resume-resync)). The signal is `watchState.isFriendsLoaded` on the server, read through `server/src/upstream/`.

**Tests**

- `server/test/db-manifest.test.ts` (new):
  - every method on the facade the server builds (after `openDatabase` in `server/src/db.ts` has installed the fork's wrappers, so `getSeenAvatarsByOwner` from `server/src/seen-avatars.ts:233` is included) has an entry, and every entry names a method that exists; fails closed on an empty list;
  - every key of `tableAlter` and `tableFixes`, plus `begin` and `commit`, is `server`;
  - every `event` entry whose method returns a row has a `set`;
  - `classifyDbCall` for each by-argument rule, including an unknown friend-log type refused;
  - the four methods 0.1a checks have entries that name their check, and a call over RPC with a bad argument (an `initUserTables` id the server has not confirmed, a non-`usr_` id to `getAllUserStats` or `getAvatarHistory`, a non-integer `friendNumber`) is still refused or made a no-op as in 0.1a; S42 still passes.
- `server/test/contracts/friend-log-types.test.ts` (new, on 0.12's parser helpers): collects the `type` strings that reach `addFriendLogHistory` in `vrcx/src/**`, following variables, and fails on one appendix A §2 does not list; and pins `addFriendLogHistoryArray` to its one caller, `migrateFriendLog` (`vrcx/src/stores/friend.js:901-908`).
- `server/test/rpc.test.ts`: an unlisted method is refused; a `server` method is refused; an `event` method is still accepted (removed in P3-05).
- `server/test/rpc-access.test.ts` (from 0.1c): a client write to `friendLogInit_<id>`, `VRCX_lastStoreTime_<id>` and `VRCX_currentUserGroups_<id>`, in any case, stores nothing and publishes nothing; a read returns the stored value.
- The access-lists contract test (0.12) now compares the client shims' `db` calls with `DB_CLIENT_METHODS`.
- `server/test/protocol/codec.test.ts` (2.1): the codec property's generator is narrowed from any JSON value with `Map`, `Set` and `undefined` in arrays to the values the manifest's methods take and return ([09 §4](../09-tests.md#4-properties)).
- Scenarios: none turn.

**Docs**

- AGENTS.md §6.2: the item "New or renamed `database.*` methods?" says the manifest test now fails on one, and the fix is a class in `shared/protocol/db-manifest.ts` ([10 §6.2](../10-delivery-plan.md#62-an-upstream-sync-after-this-plan)).
- AGENTS.md §4 seam table, "DB repository" row: the server column names the manifest as the `db` target's allow-list.
- Header comment of `http/rpc-db-policy.ts`: drop "until then, every method not refused here stays callable".

**Release / rollout.** MINOR. No operator step. A client calling a method the manifest does not list now fails loudly; none should, by the test. Roll back by redeploying the previous image.

**Done when**

- [ ] standard checks
- [ ] `tsc -p tsconfig.upstream-contract.json` passes (facade for `watchState`, if added)
- [ ] the manifest test fails when an entry is deleted by hand, and when the facade list is empty

---

### P3-02 REST observation on the server

**Tasks:** 3.3, server side (classify, apply, shared requests, favourites). **Depends on:** P3-01 (manifest classes are not used yet, but the observer's tests share the facade fixture), 0.2.

**Changes**

- `server/src/ingest/rest-observer.ts` (new).
  - `classifyResponse({ method, finalUrl, status, query }): ObservedKind | 'favourites' | null`. Applies 0.2's host rule first (final URL on the VRChat API origin, no redirect off it), then method, path and query, per [05 §5.2](../05-commit-gate.md#52-publish). Only `2xx` responses. `GET auth/user/notifications` with `type=friendRequest&hidden=true` is `hiddenFriendRequest`; without it, `notification`. `GET users/{id}/groups` is `groupList` only when `{id}` is the server's signed-in user id; any other user's list is `null` ([05 §5.2](../05-commit-gate.md#52-publish), last paragraph). `POST favorites`, `DELETE favorites/{id}`, `PUT` and `DELETE favorite/group/{type}/{group}/{userId}` are `favourites`.
  - `observeResponse(options, finalUrl, result)`: called from `WebApiShim.#observe` (`server/src/shims/webapi.ts`) beside `recordUserFromResponse` and `recordEntityFromResponse`. When `currentCaller()` (`server/src/rpc-caller.ts:27`) is not `SERVER_CALLER`, it applies the parsed body on the server (below). It returns the classified items for P3-03 to publish; nothing is published in this PR.
- `server/src/ingest/rest-apply.ts` (new). One function per kind, each calling the upstream function through `server/src/upstream/` and reproducing the call site's argument transformation:
  - `user`: `applyUser` per element; `currentUser`: `applyCurrentUser`; `publicProfile`: `applyPublicProfile` (`vrcx/src/coordinators/userCoordinator.js:65`), which commits the `Bio` row and moves the baseline;
  - `group`: `applyGroup`; `groupList`: `handleGroupList({ json, params })` (`groupCoordinator.js:1047`);
  - `notification`: `notificationStore.handleNotification({ json, params: { notificationId: json.id } })` per element, never `handlePipelineNotification`; `hiddenFriendRequest`: the same with `{ ...json, type: 'ignoredFriendRequest' }`, then `logPendingFriendRequestImport(json.senderUserId, json.senderUsername, json.created_at)` (`vrcx/src/stores/notification/index.js:814-820`); `notificationV2`: `handleNotificationV2`;
  - `groupInstances`: not applied on the server (only the server's loop fetches it).
- `server/src/ingest/favourites-refresh.ts` (new). After a client `user` write to a local favourites table (manifest entries flagged `favourites: 'friend' | 'world' | 'avatar'`, set in this PR), re-run `getLocalFriendFavorites`, `getLocalWorldFavorites` or `getLocalAvatarFavorites`; after an observed `favourites` request, re-run `refreshFavorites`. Each debounced 2 seconds. The db-write hook sits in the gateway's RPC scope end (1.4), keyed by method name.
- `server/src/shims/webapi.ts`: `Execute` shares one in-flight request between identical `GET`s (same method, URL and headers, no body), the server's own included, by a `Map<key, Promise<{Item1, Item2}>>` cleared when the promise settles ([05 §5.3](../05-commit-gate.md#53-shared-requests)). `#observe` runs once per real response.
- `server/src/upstream/`: facades for the functions above (most come from 0.8; add `logPendingFriendRequestImport` and `handleGroupList` if missing), with `handleNotification` and `handleNotificationV2` existence-only.

**Tests**

- `server/test/rest-observer.test.ts` (new): classification table, one case per row of [05 §5.2](../05-commit-gate.md#52-publish); hidden versus ordinary notifications by query; another user's group list is `null`; a response from another host, or one redirected off the VRChat origin, is `null`; a `4xx` is `null`; a server-made response is not applied again.
- `server/test/rest-apply.test.ts` (new), with recording facades: each kind calls its function with the reproduced argument; `hiddenFriendRequest` sets `ignoredFriendRequest` and calls `logPendingFriendRequestImport`; no apply reaches `handlePipelineNotification`.
- `server/test/webapi-shim.test.ts`: two concurrent identical `GET`s make one fetch and both get the result; a `POST` is never shared; a failure reaches both callers.
- `server/test/contracts/rest-observation.test.ts` (new, 0.12 helpers): every call of a function named `apply…`, and `handleGroupList`, in `vrcx/src/**` is in the observed, exempt or not-observed list of [05 §5.2](../05-commit-gate.md#52-publish); each observed entry records its call site's argument expression and the test fails when it changes; fails on a listed name or site it no longer finds, and on zero calls.
- `server/test/favourites-refresh.test.ts` (new): a `favorite/group` `PUT` and `DELETE` and a local-favourites write each trigger one debounced re-run.
- Scenarios: none turn yet (S4 needs publishing).

**Docs**

- AGENTS.md §4 seam table, "VRChat HTTP" row: the server column says client-made responses are applied on the server and identical concurrent `GET`s share one request.
- Header comment of `server/src/shims/webapi.ts` for the shared requests.

**Release / rollout.** MINOR. Effect: the server learns what clients fetch; `feed-dedup` still collapses the client's own copy of a derived row. Rollback: previous image.

**Done when**

- [ ] standard checks
- [ ] `tsc -p tsconfig.upstream-contract.json` passes with the new facades
- [ ] the observation contract test fails when one recorded argument expression is edited in a scratch copy of `vrcx/src`

---

### P3-03 `observed` for every kind, and how clients apply it

**Tasks:** 3.3, publishing and client rules; the group-instance relay folds in; phase 2's `resync: pipeline` ends. **Depends on:** P3-02.

**Changes**

- `server/src/ingest/rest-observer.ts`: publish `{ t: 'observed', kind, items, by, catchUp }` through the hub for every classified response: `by` is the client id from `currentCaller()` for a client request (sent to every other client), `null` for the server's own (sent to every client). `groupInstances` now comes from here.
- `server/src/ingest/catch-up-scope.ts` (new): an `AsyncLocalStorage` flag. Opened by:
  - the server's `WebSocket` wrapper (`installWebSocketUserAgentPolyfill`, `server/src/globals.ts:157`; AGENTS.md §3.7), which wraps the handler assigned to `onopen` so that upstream's reconnect branch (`vrcx/src/services/websocket.js:75-83`) runs inside the scope;
  - `superviseSession` (`server/src/session.ts:267`) around the re-sign-in.

  `observeResponse` sets `catchUp: true` when the flag is set.

- Remove the phase-2 `resync` sending (2.5/2.6 code in `server/src/sync/`) and the `Resync` schema from `shared/protocol`; raise PROTOCOL (0.14) ([04 §4.3](../04-sync-channel.md#43-when-the-server-sends-resync)).
- `server/src/cli.ts:764`: stop calling `installGroupInstanceRelay`; delete `server/src/group-instance-relay.ts` and `server/test/group-instance-relay.test.ts` (listed under 3.6 in the spec; it is dead from here).
- `shared/link/observed.ts` (new): `applyObserved(message, actions)`. The four rules of [05 §5.4](../05-commit-gate.md#54-applying-observed-on-a-client):
  - drop while `actions.isLoggedIn()` is false; apply a `currentUser` item only when `item.id === actions.currentUserId()`;
  - for `notification` and `hiddenFriendRequest`, call `actions.withServerWrittenNotifications(fn)`, inside which the client database shim returns the empty value for `addNotificationToDatabase` and `recordNotificationDelivery`;
  - for `catchUp: true`, set the resync flag through `actions.setResyncMute(true)` and clear it when the apply calls have settled;
  - ignore a message whose `by` is this client.
- Client seam shims (the injected action object from 2.3, in `client-web/shims/` and reused by `client-desktop/shims/`): add `applyUser`, `applyCurrentUser`, `applyPublicProfile`, `applyGroup`, `handleGroupList`, `handleNotification`, `handleNotificationV2`, `handleGroupUserInstances`, `withServerWrittenNotifications`. The flag lives in a small module beside the database shims (`client-web/shims/notification-write-scope.ts`, new), read by both database shims.

**Tests**

- `shared/link/observed.test.ts` (new, recording fakes): signed-out drop; `currentUser` for another id ignored; notification writes suppressed only inside the scope; `catchUp` sets and clears the mute, also when an apply throws; own `by` ignored.
- `server/test/catch-up-scope.test.ts` (new): a request issued from a wrapped `onopen` handler and from the re-sign-in path is tagged; one issued later from a timer the scope did not start is not.
- `server/test/rest-observer.test.ts`: publishing, `by` for client and server requests.
- Scenarios turning: **S4**, **S40**, **S41**.

**Docs**

- AGENTS.md §4 seam table: "Pipeline WS" row says the server's catch-up reaches clients as `observed` with `catchUp`, not a resync.
- AGENTS.md §6.2: add "`apply*` call added or changed? The REST observation contract test names it; put it in observed, exempt or not observed."

**Release / rollout.** MINOR with the PROTOCOL raise; the server and its clients go together, as for every phase-2 MINOR ([10 §5](../10-delivery-plan.md#5-release-and-rollback)). Rollback: previous image; desktops downgraded by hand.

**Done when**

- [ ] standard checks
- [ ] S4, S40, S41 run as ordinary tests in `integration`
- [ ] the relay-policy test (2.5) still passes

---

### P3-04 Commit gate on the server: `row` and `changed`

**Tasks:** 3.2, server side. **Depends on:** P3-01.

Clients still write their own copies here; they ignore `row` and `changed` until P3-05. Main stays releasable because `feed-dedup` still collapses duplicates.

**Changes**

- `server/src/commit/gate.ts` (new): `installCommitGate(database, publish)`.
  - For every manifest entry with a `set` and `returnsRow`, whatever its class in phase 3 (so the `user` game-log writers too), wrap the method: when it returns a row, pass `() => publish({ t: 'row', set, rows: [row] })` to the gateway's `afterCommit` (below), never `publish` directly. For a `user` write over RPC the request record is inserted and the `COMMIT` sent after the method returns, and either can fail; a row published on return would then be one that was rolled back ([04 §3](../04-sync-channel.md#3-ordering), [05 §3.1](../05-commit-gate.md#31-on-the-server)). `addGamelogJoinLeaveBulk` publishes its array as one message.
  - For every entry with `changed`, feed the coalescer below through `afterCommit` too.
  - Installed in `server/src/db.ts` (or its `db/` successor) **before** `installFeedDedup`, so it sits beneath it: a duplicate `feed-dedup` collapses never reaches the original method and publishes nothing.
  - Leave the hook for phase 4's ingest context (an exported `currentIngestContext()` returning `null` here) with a comment pointing at [05 §3.1](../05-commit-gate.md#31-on-the-server).
- `server/src/db/gateway.ts` (from 1.4): `afterCommit(fn)` ([07 §3.3](../07-database-worker.md#33-settled-statements-and-one-transaction-per-user-write)). Inside a scope that owns an outer transaction, queue `fn` on it; after the worker's reply to the `COMMIT`, run the queue in order; on any `ROLLBACK` (an error in the method, the request record's insert failing, a failed `COMMIT`, the stall rule), discard it. Outside a transaction, run `fn` once the scope's statements issued so far have settled. A savepoint's `ROLLBACK TO` leaves the queue alone.
- `server/src/commit/changed.ts` (new): `publishChanged(set, by)`, one message per set per second; `by` is kept only when every merged change has the same `by`, otherwise `null` ([05 §4](../05-commit-gate.md#4-sets-that-are-re-read)). Sets: `friendLog` (any `addFriendLogHistory` write, any caller), `gamelog` (`updateGamelogVideoPlayName`, `updateGamelogLocationTimeToDatabase`).
- `scripts/coverage.mts`: a per-folder floor of 80% lines and branches for `server/src/commit/**` (Vitest glob thresholds), as [08 §5](../08-structure-and-tooling.md#5-checks) asks of the item that creates the folder.

**Tests**

- `server/test/commit-gate.test.ts` (new), on a scratch database: one `row` per insert, with the right `set`; nothing published when the insert returns no row or throws; a duplicate collapsed by `feed-dedup` publishes once; **failure between insert and commit**: a gated `user` write over RPC (a game-log writer) whose request-record insert is made to throw, and one whose `COMMIT` is made to fail, publish no `row`, reply with the error and leave no such row in the table; with the worker's `COMMIT` reply held back, nothing is published until it is released; a rolled-back write publishes no `changed`; `changed` coalescing and the `by` merge rule.
- `server/test/db/gateway.test.ts` (from 1.4): `afterCommit` inside a transaction runs after the `COMMIT` reply, in order; on `ROLLBACK`, a failed `COMMIT` and a stall rollback it never runs; a savepoint's `ROLLBACK TO` keeps the queue; outside a transaction it runs once the scope's statements have settled.
- `server/test/contracts/row-router.test.ts` (new), server half: every manifest method with `returnsRow` has a `set`; the lookup `type`-to-table map of [05 §3.3](../05-commit-gate.md#33-pushes-against-table-lookups) (data in `shared/protocol/row-sets.ts`, new) covers every `'…' AS type` literal and every stored `type`/`resource_type` writer the parser finds in `vrcx/src/services/database/feed.js` and `gameLog.js`; fails on none found.
- Scenarios: none turn.

**Docs**

- Header comment of `server/src/feed-dedup.ts`: it now sits above the gate; its deletion date is P3-12.

**Release / rollout.** MINOR. Extra messages on the channel only. Rollback: previous image.

**Done when**

- [ ] standard checks, including the new folder floor

---

### P3-05 Client gate: manifest-driven shim, row router, enforcement on

**Tasks:** 3.1 enforcement, 3.2 client side, the Bio alert. **Depends on:** P3-03, P3-04.

This is the PR that makes the server the only committer. It is large because the shim, the router and the server's refusal must change together: with only some of them, a client either loses rows from its screen or shows them twice.

**Changes**

- `shared/protocol/db-manifest.ts`: delete `DB_GATE_ENFORCED`; `DB_CLIENT_METHODS` drops `event`.
- `server/src/http/rpc-db-policy.ts`: refuse `event` ("`database.<m>` is committed by the server"); apply `classifyDbCall`, answering a `drop` with `{ ok: true, result: null }` and no call. S3.
- `client-web/shims/database-core.ts` (new): `createDatabaseShim(rpcCall, router)`, one module for both clients ([05 §2](../05-commit-gate.md#2-client-database-shim)):
  - `read`, `user`, `maintenance`: RPC;
  - `event` and a by-argument `drop`: `Promise.resolve(emptyValue)` with no request; `server`: a rejected promise with a clear error;
  - a dropped `addBioToDatabase` records `(userId, bio)` for 60 seconds for the Bio alert rule;
  - lookups (`lookupFeedDatabase`, `searchFeedDatabase`, `lookupGameLogDatabase`, `searchGameLogDatabase`) tell the router that a lookup for the table is in flight, and hand it the reply's keys;
  - a row-returning write of a pushed set that this client still makes (the game-log writers in phase 3) tells the router that an own write for the table is in flight, and hands it the returned key, so the router skips the push of the same row;
  - `onceForRow`, `feedWrites`, `seenFeedRows` and `pipelineOnlyWrites` are removed.
- `client-web/shims/database.ts` and `client-desktop/shims/database.ts`: each becomes `createDatabaseShim` with its transport (`./rpc-client.ts`, `./agent-rpc.ts`) plus the existing `dbVars` and `localOverrides`. `client-desktop/shims/database-dispatch.ts` is unchanged.
- `shared/link/row-router.ts` (new): `createRowRouter(actions)`, imports nothing from `vrcx/` ([08 §2](../08-structure-and-tooling.md#2-boundary-rules)).
  - `feed.*` → `actions.addFeedEntry(row)`; `gamelog.*` → `actions.addGameLog(row)`.
  - Keys are `(table, rowId)`; lookup rows map `type` to the table with `shared/protocol/row-sets.ts`.
  - Hold a table's rows while a lookup or an own write for it is in flight; apply one task after the reply; skip keys in the last lookup reply or already applied; at most 5,000 applied keys per table, then reload ([05 §3.3](../05-commit-gate.md#33-pushes-against-table-lookups)).
  - More than 200 rows for one table within a second: drop them and reload once ([05 §3.4](../05-commit-gate.md#34-bursts)).
  - `feed.bio`: also `actions.queueFeedNoty(row)` and `actions.addSharedFeedEntry(row)`, unless the shim recorded the same `(userId, bio)` ([05 §3.2](../05-commit-gate.md#32-on-a-client)).
  - `changed`: after 2 seconds, `friendLog` → `actions.initFriendLogHistoryTable()`, `gamelog` → the 2.6 reload; ignore one whose `by` is this client.
  - Every reload goes through 2.6's per-table reload.
  - A counter of pushed rows for which no local entry existed, kept for D2 ([10 §7](../10-delivery-plan.md#7-risks), R7), exposed in the link's debug state and logged once a minute when non-zero.
- Client seam shims (injected actions): add `addFeedEntry`, `addGameLog`, `queueFeedNoty`, `addSharedFeedEntry` (`sharedFeedStore.addEntry`), `initFriendLogHistoryTable`. Register the router for `row` and `changed` in the link.
- `scripts/coverage.mts`: `shared/link/row-router.ts` falls under the link's floor (2.3); no new folder.

**Tests**

- `shared/link/row-router.test.ts` (new): lookup-then-push and push-then-lookup give one row (S15 at unit level); own-write race gives one row; bursts reload once; overflow reloads; `feed.bio` alerts once, and not when the shim recorded the same change; `changed` waits 2 seconds and ignores its own `by`.
- `client-web/shims/database-core.test.ts` (new, run by `server/vitest.config.ts`'s `client-shims` project): empty values per class (`[]` for `addGamelogJoinLeaveBulk`), promises not plain values; by-argument rules; `server` rejects; no request for `event`.
- `server/test/contracts/row-router.test.ts`: client half: every `set` has a router entry.
- `server/test/rpc.test.ts`: `event` refused; `groupChange` and derived friend-log types answered ok with nothing written.
- `server/test/feed-dedup.test.ts`: unchanged; it still passes until P3-12.
- Scenarios turning: **S1**, **S2**, **S3**, **S15**, **S16**, **S38**, **S39**.

**Docs**

- README "What this fork adds", Architecture, browser-client bullet: the Feed and Game Log update live in every client, and each event is stored once, by the server.
- AGENTS.md §4 seam table, "DB repository" row: the web and desktop columns say `event` methods return their empty value, and committed rows arrive as `row`; the server column drops the `feed-dedup` description in favour of the gate (with a note that `feed-dedup` stays until P3-12).
- AGENTS.md §6.2: add "Row router test failed? A new row-returning `event` method or lookup `type`: add its set or map row in `shared/protocol/row-sets.ts`."
- Header comments of both database shims.

**Release / rollout.** MINOR. Must not be released without P3-03 (it is merged after it). A desktop older than this MINOR is refused at connect by phase 2's protocol check, so no old client meets the refusal. Rollback: previous image; desktops downgraded by hand; rows written meanwhile are ordinary rows.

**Done when**

- [ ] standard checks
- [ ] S1, S2, S3, S15, S16, S38, S39 pass in `integration`
- [ ] headless-client boot test (0.11b) passes with the new aliases unchanged

---

### P3-06 Automatic replies and the temporary auto-accept list on the server

**Tasks:** 3.4 (derived `notification`, automatic replies, `tempAutoAccept` target, notices for the two replies). **Depends on:** P3-05, decision **D4** (taken by the owner on 10 December 2026).

The list moves in the same PR as the replies: moved first, every client would answer with the server's list; moved after, nobody would answer in between.

**Changes**

- Server pipeline tap (2.5's relay, `server/src/sync/` or `server/src/ingest/`): for `notification` frames, publish `{ t: 'notification', json: content }` after the server's own `handlePipeline` has run, instead of the raw `vrc` frame ([05 §7.2](../05-commit-gate.md#72-automatic-replies)). The message comes from a wrapper around the server's `notificationStore.handlePipelineNotification`, installed in `server/src/app.ts` after the stores exist (no upstream edit), so it follows the server's handling and its automatic reply. Until this PR, phase 2 relays `notification` raw, as P2-Q1 recommends ([05 §6](../05-commit-gate.md#6-relay-policy)); here `shared/protocol/relay-policy.ts`'s list of derived types still relayed raw (`DERIVED_FROM_3_4` in the phase-2 plan) is emptied, so `notification` is derived. If P2-Q1 chose derived in phase 2, the message already exists and this bullet only checks it.
- `shared/link/`: on `notification`, call `actions.applyNotification(json)`, which the client seam shims now wire to `notificationStore.handleNotification({ json, params: { notificationId: json.id } })` only, never `handlePipelineNotification`, so a client makes no automatic reply.
- `server/src/features/temp-auto-accept.ts` (new): the `tempAutoAccept` RPC target, `get()` → `{ enabled, userIds }`, `setEnabled(enabled)`, `setUserIds(userIds)`. It drives the overlay module's refs in the server process (`vrcx/src/shared/utils/tempAutoAccept.js`, through a facade in `server/src/upstream/`), so the server's `handlePipelineNotification` reads them (`vrcx/src/stores/notification/index.js:304`). It persists per D4, as the owner decided on 10 December 2026 (across server restarts, switching itself off a configurable number of hours after it was turned on: a shared setting, `VRCXHeadless_tempAutoAcceptHours`, 12 by default, 1 to 72, shown in the Auto Change Status dialog's list), in a new server-only config key, `VRCXHeadless_TempAutoAccept` (`{ enabled, userIds, enabledAt }`), added to `rpc-access.ts`'s server-only list so no client reads or writes it directly. Each change publishes `changed: tempAutoAccept`.
- `server/src/rpc.ts` (or its `http/` successor): register the target; `shared/protocol/access.ts`: its method list ([13 §4.4.1](../13-access-control.md#441-targets-added-by-the-plan)).
- `client-web/shims/temp-auto-accept.ts` (new): the same exports as the overlay module (`tempAutoAcceptEnabled`, `tempAutoAcceptUserIds`, `isTempAutoAcceptSender`, `setTempAutoAcceptEnabled`, `setTempAutoAcceptUserIds`, `restoreTempAutoAccept`). The refs mirror the server's list: loaded at start and on `changed: tempAutoAccept`; the setters call the RPC and then apply the reply.
- `client-web/aliases.ts`: `'vrcx/src/shared/utils/tempAutoAccept.js': 'client-web/shims/temp-auto-accept.ts'`.
- `client-desktop/shims/temp-auto-accept-dispatch.ts` (new), like `database-dispatch.ts`: local mode keeps the overlay module, headless mode uses the web shim's server-backed implementation (moved to a shared place both clients may import, if 2.3 set one up). `client-desktop/aliases.ts` gains the same key pointing at it.
- `server/src/shims/toast.ts`: a `notice` hook. A toast whose text matches one of the relayed patterns publishes `{ t: 'notice', kind: 'toast', level, text }` as well as logging it. This PR lists two patterns, `/^Auto invite sent to /` and `/^Auto declined friend request from /` ([05 §7.6](../05-commit-gate.md#76-notices-what-the-server-did-on-the-users-behalf)); the list lives in `server/src/commit/notices.ts` (new).
- `shared/link/`: on a `toast` notice, `actions.showToast(level, text)` (client seam shim: `vue-sonner`'s `toast[level]`).

**Tests**

- `server/test/temp-auto-accept.test.ts` (new): target methods; persistence across a reopen; expiry after the configured hours; the key is refused to a client's `config` target; `changed` is published.
- `server/test/contracts/temp-auto-accept-shim.test.ts` (new): the shim has every export of `vrcx/src/shared/utils/tempAutoAccept.js`.
- `client-web/shims/temp-auto-accept.test.ts` (new): refs follow `changed`; setters call the RPC.
- `server/test/notices.test.ts` (new): a matching toast publishes one notice; a non-matching one only logs.
- `server/test/sync/pipeline-tap.test.ts` (2.2): a `notification` frame now produces no `vrc` message and one `notification` message, published after the server's `handlePipelineNotification` returns; the relay-policy test (2.5) still passes with the derived list.
- Scenarios turning: **S5**.

**Docs**

- README "What this fork adds", desktop features, the temporary auto-accept bullet: kept on the server and works with every client closed; switches itself off after the configured hours (12 by default); a list on before the upgrade must be turned on again.
- `server/README.md`: the list is held by the server; operators see it in nothing new, but a redeploy keeps it.
- AGENTS.md §4 seam table: a row for the `tempAutoAccept` target. §7 "Credentials are stored as upstream stores them": unchanged.
- Header comment of `overlay/src/shared/utils/tempAutoAccept.js` ("The headless server runs this same file but never has the list turned on") is rewritten: the server's copy is the one that answers. This edits an overlay file only.

**Release / rollout.** MINOR. Behaviour change for users: a list turned on before the upgrade lived in the app; after it, the list starts empty on the server and must be turned on again. Say so in the release notes, with a line that automatic invite replies and declines now come from the server only, which uses the API location rather than a desktop's game-log location ([05 §7.2](../05-commit-gate.md#72-automatic-replies)). Rollback: previous image; the stored key is ignored by older servers.

**Done when**

- [ ] standard checks
- [ ] S5 passes
- [ ] the access-lists contract test covers `tempAutoAccept`

---

### P3-07 Old-print clean-up on the server, the other notices, the automatic-requests check

**Tasks:** 3.4 (old-print hook, Auto Change Status and old-print toasts, inventory and free-store dialogs, the static automatic-requests scan). **Depends on:** P3-06.

**Changes**

- `overlay/src/shared/utils/serverAttached.js` (new): `isServerAttached()`, read at call time: `true` when `WEB` is true, or when `LINUX` is true and `globalThis.vrcxDesktopAgent?.mode !== 'local'` (the same rule as `client-desktop/shims/mode.ts`); `false` on the server, where both flags are false.
- **New patch** `patches/fork-hooks/old-print-cleanup-on-server.patch` (`vrcx:which src/stores/gallery.js` finds none today): in `tryDeleteOldPrints` (`vrcx/src/stores/gallery.js:582`), after `await refreshPrintFavorites();` (`:587`), `if (isServerAttached()) { return; }`, plus its import. Edited as a commit in `vrcx/` on `fork/patched`, written back with `pnpm run vrcx:export`, and added to `patches/series` after the other `fork-hooks` entries. A patch because no alias can reach a private function the store calls directly (`gallery.js:124-126`), and an early return keeps upstream's lines where they are (invariant 7). The commit message records the intent: the server alone deletes old prints (D9), a client keeps the refreshes, local mode is unchanged.
- `server/src/commit/notices.ts`: add `/^Old print automatically deleted: /` and `/^Status automatically changed to /`. The client refreshes its print table when the old-print notice arrives (`actions.refreshPrintTable()`).
- `server/src/commit/notices.ts`: watch `notificationStore.inventoryBundleDialog` and `freeStoreItemDialog` (exported by the store, `vrcx/src/stores/notification/index.js:1575-1576`) through a facade; when one becomes visible with items, publish `{ t: 'notice', kind: 'inventoryBundles' | 'freeStoreItems', items }` ([05 §7.5](../05-commit-gate.md#75-inventory-and-free-store-checks)). No patch.
- `shared/link/`: on a dialog notice, `actions.mergeDialogItems(kind, items)` (client seam shim: add the items whose `id` the dialog does not hold, then set `visible`).

**Tests**

- `overlay/src/stores/__tests__/gallery.fork.test.js` (new): with `isServerAttached()` true, `tryDeleteOldPrints` calls `refreshPrintTable()` and `refreshPrintFavorites()` and no `deletePrint`; false, upstream's behaviour.
- `overlay/src/shared/utils/__tests__/serverAttached.test.js` (new): web, headless desktop, local desktop, server.
- `server/test/contracts/relayed-toasts.test.ts` (new): each pattern matches a toast text in `vrcx/src/**` (`gallery.js:614`, `notification/index.js:388`, `:418`, `userCoordinator.js:1164`); fails on none found.
- `server/test/contracts/automatic-requests.test.ts` (new): from each `handlePipeline` case and each `observed` and `notice` client handler, follow calls through `vrcx/src/**` and list request calls with their HTTP method; a non-`GET` reached from a client path fails unless on the server-only list (`handlePipelineNotification`'s replies, `tryDeleteOldPrints`'s `deletePrint`); fails if it finds no request calls ([05 §7.1](../05-commit-gate.md#71-what-a-client-may-still-send-on-its-own)).
- `server/test/notices.test.ts`: dialog notices.
- Scenarios turning: **S14**.

**Docs**

- `patches/README.md`: the new patch under `fork-hooks`.
- AGENTS.md §6.2: add the hook to re-read: "`tryDeleteOldPrints` or its callers changed? Re-read `fork-hooks/old-print-cleanup-on-server.patch`" ([10 §6.2](../10-delivery-plan.md#62-an-upstream-sync-after-this-plan)).
- README "What this fork adds", UI and behaviour changes: every connected client shows what the server did on your behalf (auto invite, auto decline, auto status change, old-print clean-up) and the new inventory-bundle and free-store dialogs.

**Release / rollout.** MINOR (the overlay file and the patch count as their upstream paths; the server change makes it MINOR anyway). Rollback: previous image; a rolled-back desktop deletes prints again, as today.

**Done when**

- [ ] standard checks
- [ ] `pnpm run vrcx:export` leaves `patches/` unchanged after the commit (`vrcx:check`)
- [ ] S14 passes with no listed exception

---

### P3-08 Spike SP2: the key-to-field table

**Tasks:** SP2 ([09 §6](../09-tests.md#6-spikes), criteria [05 §8.7](../05-commit-gate.md#87-spike-sp2)). **Depends on:** the headless client (0.11b) and phase 2. Can start as soon as phase 2 is in, in parallel with P3-01 to P3-07; must merge before P3-09.

**Changes**

- A prototype on a throwaway branch: a draft table and a server-side apply for a sample of keys from every settings store, run against two headless clients.
- What merges:
  - `shared/protocol/settings-keys.ts` (new): the draft table as data, every key each initialiser reads (`initGeneralSettings`, `initAppearanceSettings`, `initAdvancedSettings`, `initNotificationsSettings` with `initSharedFeedFilters`, `initDiscordPresenceSettings`, `initTrayDotSettings`, `initWristOverlaySettings`, and `vrcxStore.init`'s `VRCX_clearVRCXCacheFrequency`), with columns key, store, fields, parse, type, effect, wholeValue. Not yet used by any code.
  - `server/test/scenarios/settings-startup-writes.test.ts` (new): a headless client connects, loads its settings and makes no config write other than the listed init-time writes (`VRCX_trustColor`, the `sharedFeedFilters` migration with its `remove('VRCX_queueReadyAlarm')`, and any the spike adds).
  - The result, as a MADR record in `docs/decisions/` (folder from 0.15): pass or the narrowed table, the init-time write list, the watcher decisions, and keys left as "needs a restart".

**Tests.** The scenario above; it gates pull requests from here.

**Docs.** The record. Nothing else.

**Release / rollout.** None (tests and docs).

**Done when**

- [ ] every SP2 criterion has a recorded answer
- [ ] standard checks

---

### P3-09 Config versions and stale-write refusal

**Tasks:** 3.5 (versions, `{value, version}` reads, `base`, `staleBase`, equal-value writes, the publish allow-list). **Depends on:** P3-08, P3-01, P3-04 (its gateway `afterCommit`, through which config messages are published).

**Changes**

- `server/src/db/config-versions.ts` (new): creates `config_version (key TEXT PRIMARY KEY, version INTEGER NOT NULL)` at start-up, as `cookies.ts:96` creates its table ([07 §7](../07-database-worker.md#7-fork-owned-tables)). `installConfigVersions(configRepository, publish)` wraps the server's `configRepository` set and remove methods, for every caller: read the stored value, and if equal, store nothing and return the current version; otherwise write and raise the version in one gateway transaction. `getVersion(key)` for reads. Keys lowercased as `vrcx/src/services/config.js:6-8` stores them.
- Publishing moves into this wrapper, through the gateway's `afterCommit` (P3-04), so a `config` message leaves only after the value, its version and its request record have committed, and never for a write that rolled back ([04 §3](../04-sync-channel.md#3-ordering)): a client's write is published to the others; a server write only if its key is on `PUBLISH_ALLOW_LIST` (the table keys from `shared/protocol/settings-keys.ts` and the non-setting keys of [05 §8.2](../05-commit-gate.md#82-between-clients)); server-only keys never; `savedCredentials` without its value; `VRCX_currentUserGroups_*` never. Every published value comes from `rpc-access.ts`'s read function. Each `config` message carries the version.
- `server/src/rpc-access.ts`: config read replies become `{ value, version }` (appendix B `ConfigReadResult`); a write returns `{ version }`; a write of a `wholeValue` key needs `base`: missing or older than the stored version, refused with `code: 'staleBase'` and `current: { value, version }`, unless the value equals the stored one. JSON values are checked for `__proto__`, `constructor` and `prototype` at every depth ([05 §8.5](../05-commit-gate.md#85-validation)).
- The request record (2.7): the config write and its record share the transaction.
- `client-web/shims/config.ts` and `client-desktop/shims/config.ts`: record `version` from read replies, write replies and `config` messages beside the cached value; return only `value` (invariant 4); send `base` for `wholeValue` keys; on `staleBase`, apply `current` to the cache and hand it to the live-setting path (P3-11 fills it in; until then the existing reload prompt). Never cache `savedCredentials` (0.1c).
- `client-web/shims/config-sync.ts`: apply a `config` message only if its version is newer than the held one.

**Tests**

- `server/test/config-versions.test.ts` (new): equal write raises nothing and publishes nothing; changed write raises once; crash between write and version cannot happen (one transaction; inject a failure after the write), and that failed write publishes no `config` message.
- `server/test/rpc-access.test.ts`: read reply shape; `staleBase` with and without `base`; equal-value write accepted with any `base`; prototype keys refused.
- `server/test/contracts/config-keys.test.ts` (new): every config key the server's code writes (parser scan over `server/src/**` and the stores it runs) is server-only, server-written (§1.3), or on the publish allow-list.
- `client-web/shims/config.test.ts`: versions recorded; `base` sent; older message ignored.
- Scenarios turning: **S34**.

**Docs**

- AGENTS.md §6.3: `config_version` joins the expected schema differences.
- AGENTS.md §4 seam table, "Config KV" row: read replies carry a version, whole-value keys need `base`.
- `docs/known-limitations.md`, the settings-sync entry: a stale whole-value write is refused and the client shows the current value.

**Release / rollout.** MINOR. New table, additive. Rollback: previous image ignores `config_version`; versions restart from the stored values' current state after a roll forward (a key with no row is version 0).

**Done when**

- [ ] standard checks
- [ ] `node --import ./server/register-hooks.mts server/src/cli.ts info` and a `serve` boot against a scratch database show the table created
- [ ] S34 passes

---

### P3-10 Settings applied on the server

**Tasks:** 3.5 (key-to-field table, server apply, effects, watchers, contract tests). **Depends on:** P3-09.

**Changes**

- `shared/protocol/settings-keys.ts`: the final table from SP2's record; `type` per key; `wholeValue` for the keys of [05 §8.4](../05-commit-gate.md#84-concurrent-writes-to-whole-value-keys); an exclusion list for `VRCXStorage`-backed fields. `VRCX_trustColor` is not `wholeValue`: upstream's appearance initialiser resets it to the defaults at every start, in every process (`vrcx/src/stores/settings/appearance.js:284-287`), so its row is a single value, last write wins, marked `resetAtStart` (05 §8.4).
- `server/src/commit/settings-apply.ts` (new): after a client's config write commits, parse the stored value with the row's rule and assign the row's fields through facades in `server/src/upstream/` (one ref, a field set such as `VRCX_sidebarSortMethods`'s four refs, or a named apply function copied from the initialiser), then run the row's effect: `setNextClearVRCXCacheCheck` for `VRCX_clearVRCXCacheFrequency`, `updateLocalFavoriteFriends` for `VRCX_localFavoriteFriendsGroups`, `saveDiscordOption` for the Discord options, and the inventory and free-store checks through upstream's own watchers ([05 §8.1](../05-commit-gate.md#81-to-the-server-the-key-to-field-table)). Called from `installConfigVersions` for client writes only, in the same request.
- Value-type check for table keys in `rpc-access.ts` (refused writes return an error and store nothing).

**Tests**

- `server/test/settings-apply.test.ts` (new): one case per row kind; `VRCX_sidebarSortMethods` sets four refs; each effect runs once; a key not in the table changes no field.
- `server/test/contracts/settings-table.test.ts` (new): each initialiser's keys, getters and defaults match the table or the exclusion list; a key assigned to several refs names a field set or an apply function; a row marked `resetAtStart` (`VRCX_trustColor`) expects the initialiser's reset, and fails if upstream starts keeping the stored value; each apply function matches its initialiser lines (as 2.6's reload drift test does); fails on no keys found.
- `server/test/contracts/settings-watchers.test.ts` (new): every `watch` in `vrcx/src/stores/**` whose source reads a settings store is listed with its decision (`notification/index.js:164-184`, `friend.js:369-374`, and any the scan finds).
- Scenarios turning: **S6**.

**Docs**

- AGENTS.md §6.2: add "Settings table test failed? A new setting, default or watcher: add its row in `shared/protocol/settings-keys.ts`, or its watcher decision."
- AGENTS.md §4 seam table, "Config KV" row: the server applies table keys to its own stores.

**Release / rollout.** MINOR. Rollback: previous image (server settings again need a restart).

**Done when**

- [ ] standard checks
- [ ] S6 passes; SP2's scenario still passes

---

### P3-11 Settings applied live on clients

**Tasks:** 3.5 ([05 §8.2](../05-commit-gate.md#82-between-clients)). **Depends on:** P3-10.

**Changes**

- `client-web/shims/settings-live.ts` (new, used by both clients): for a `config` message or a `staleBase` reply, a table key is parsed and assigned to the client's store field with the link muted, and the row's effect runs; a key with a client effect that cannot run from outside (a theme) shows the reload prompt; a key not in the table updates the cache silently.
- `client-web/shims/config-sync.ts`: `handleConfigFrame` calls it; `promptReload()` only for the keys the table marks; `registerLiveSetting` stays for keys already registered.

**Tests**

- `client-web/shims/settings-live.test.ts` (new): live apply without echo (no config write sent); non-table key, no prompt; theme key prompts.
- A two-headless-client case added to SP2's scenario file: a change in one appears in the other's store field.

**Docs**

- `docs/known-limitations.md`: the "Settings sync prompts a reload instead of applying live" entry is rewritten: only the keys whose effect cannot run from outside still prompt.
- README "What this fork adds", Architecture, browser-client bullet: settings changed on one device apply live on the others.

**Release / rollout.** MINOR: 0.14 classes `shared/**` and the link as MINOR, and the client shims change with them. Rollback: previous image.

**Done when**

- [ ] standard checks

---

### P3-12 Deletions

**Tasks:** 3.6 ([05 §9](../05-commit-gate.md#9-what-is-deleted)). **Depends on:** P3-05 (the `groupChange` rule and `setUserProfile` as `event` are in), P3-03.

**Changes**

- Delete `server/src/feed-dedup.ts` and `server/test/feed-dedup.test.ts`; remove `installFeedDedup` from `server/src/db.ts`. Keep `server/src/rpc-caller.ts` (the observer and the hub use `currentCaller`); rewrite its header, which names `feed-dedup` as its reason.
- The gateway's wrap list: drop the `feed-dedup` exclusion, so the five feed writers, `addFriendLogHistory` and `addNotificationToDatabase` run in one transaction with their request record ([07 §3.3](../07-database-worker.md#33-settled-statements-and-one-transaction-per-user-write)).
- Remove the server's special case for `groupChange` notifications wherever it remains; keep the `dedupe-group-changes` command (`server/src/cli.ts`) for rows already stored.
- Remove the `vrcx-headless-config-changed` and `vrcx-headless-group-instances` constants and any reader left after 2.5 (`server/src/config-sync.ts` `CONFIG_CHANGED_TYPE`, `client-web/shims/config-sync.ts`, `client-web/shims/stream-frames.ts` if still present).

**Tests**

- S19 and S20 (2.7) now assert "exactly once" for the former `feed-dedup` methods too ([09 §2.2](../09-tests.md#22-unit-and-integration-tests-the-design-names)).
- `server/test/db.test.ts`: the facade has no `feed-dedup` wrapper.

**Docs**

- AGENTS.md §4 seam table, "DB repository" row: the `feed-dedup` text goes.
- `server/README.md`: `dedupe-group-changes` is for rows stored before this release.

**Release / rollout.** MINOR. Rollback: previous image; an older server re-installs `feed-dedup` on its own.

**Done when**

- [ ] standard checks
- [ ] knip reports no export left from the deleted modules

---

### P3-13 Phase acceptance

**Tasks:** phase 3 acceptance ([10 §2](../10-delivery-plan.md#phase-3-commit-gate)). **Depends on:** P3-01 to P3-12.

**Changes**

- `server/test/scenarios/properties/single-committer.test.ts` (new, fast-check over the harness): for generated interleavings of pipeline frames, REST responses through a client and client reconnects, the committed rows equal those of a run with no client. A fixed seed and a few runs in the pull-request set; more runs nightly.
- The acceptance PR description records: every phase-3 scenario green, the contract tests' fail-closed runs, SP2's record, and the R7 counter from the owner's server over a week, for D2.
- A check that every doc each PR named was updated ([10 §2](../10-delivery-plan.md#2-phases), documentation rule).

**Tests.** The property above.

**Docs.** Only what the check finds missing.

**Release / rollout.** None by itself; the phase's MINOR is cut after it.

**Done when**

- [ ] standard checks, and the nightly `integration` set (still-`fails` scenarios report their state)
- [ ] the property passes for pipeline and REST inputs

## Order and parallelism

```
P3-01 ──> P3-02 ──> P3-03 ──┐
   └────> P3-04 ────────────┴──> P3-05 ──> P3-06 ──> P3-07
                                   └──────────────────────> P3-12
P3-08 (from the end of phase 2) ──> P3-09 ──> P3-10 ──> P3-11
P3-04 ──────────────────────────────┘
everything ──> P3-13
```

- P3-02 and P3-04 can be built in parallel after P3-01.
- P3-08 (SP2) runs alongside P3-01 to P3-07; P3-09 needs only P3-01, P3-04 (for `afterCommit`) and P3-08, so the settings line (P3-09 to P3-11) can proceed in parallel with P3-05 to P3-07.
- P3-12 waits for P3-05 only; it can go before or after P3-06/07.

## Phase acceptance

| Acceptance item ([10 §2](../10-delivery-plan.md#phase-3-commit-gate))                                                | Delivered by                         |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| S1, S2, S3, S15, S16, S38, S39                                                                                       | P3-05                                |
| S4, S40, S41                                                                                                         | P3-03                                |
| S5                                                                                                                   | P3-06                                |
| S6                                                                                                                   | P3-10                                |
| S14                                                                                                                  | P3-07                                |
| S34                                                                                                                  | P3-09                                |
| Single-committer property for pipeline and REST inputs                                                               | P3-13                                |
| Contract tests fail closed: observation; row router; settings table and watchers; automatic requests; relayed toasts | P3-02; P3-04/05; P3-10; P3-07; P3-07 |
| SP2's record lists the accepted init-time writes (`VRCX_trustColor` rewrite, `sharedFeedFilters` migration)          | P3-08                                |

## Risks and open questions

- **D4, decided by the owner on 10 December 2026.** The list is kept across server restarts and switches itself off a set time after it was turned on. Beyond the recommendation, the time is a shared setting: 12 hours by default, 1 to 72, with no "never".
- **D2 stays open.** P3-05 adds the R7 counter; P3-13 records the figure. Nothing in this plan ties alerts to rows.
- **Phase-2 names.** This plan names modules phase 2 creates (hub `publish`, the injected action object, the per-table reload, the resync flag). If the phase-2 plan names them differently, use its names. If 2.2 did not refuse connects before the account is initialised, P3-01 adds it.
- **`notification` between 2.5 and P3-06.** The spec now says phase 2 relays pipeline `notification` frames raw, so clients keep answering until P3-06 ([05 §6](../05-commit-gate.md#6-relay-policy)); that is open question P2-Q1's recommendation ([10 §8](../10-delivery-plan.md#8-decisions)). If the owner chooses derived in phase 2, the message already exists and P3-06 only removes the clients' replies.
- **0.1a's layers stay in place.** Phase 3 does not change the bound-parameters patch, the table-prefix rule or the contract scan; P3-01 moves the RPC type checks into manifest entries without loosening them. Their severity is low, as defence in depth ([13 §1.3](../13-access-control.md#13-threat-model)), so nothing here hurries them.
- **Observation volume.** Every page of the server's own friends poll is published to every client. If the soak (2.9) shows a cost, publish only pages whose items changed since the last publish; that is a change to the observer, not to the clients.
- **Shared `GET`s and `by`.** When two clients' identical `GET`s share one request, the response is observed once, with the first caller's `by`; the second caller receives its own reply and the `observed` message too, and applies the same object twice, which [05 §5.2](../05-commit-gate.md#52-publish) says is harmless except for `currentUser`, which the id rule covers.
- **P3-05 size.** It is the one PR that cannot be split without a release in which rows are lost from screens or shown twice. Review it in three commits: server refusal, shim, router.
- **Settings table size.** Upstream's settings stores make about 160 config writes; the table and its contract test are the largest data change of the phase. SP2 may narrow it ("needs a restart" for keys that fail).

## Spec discrepancies

Every item this plan reported is fixed in the spec, 9 December 2026, and the PRs above follow the corrected text. One inconsistency found while checking the fixes is still open (13).

1. **Order of 3.1/3.2 against 3.3.** Fixed in the spec, 9 December 2026: the gate's client half switches on only once 3.3 is in, so S38 and S39 do not regress ([10 §2](../10-delivery-plan.md#phase-3-commit-gate), "Order"; [05](../05-commit-gate.md) "Order inside phase 3"). P3-05 after P3-03.
2. **Refusal and shim must land together.** Fixed in the spec, 9 December 2026: the `event` refusal is written in 3.1 and switched on with 3.2's client shim ([10 §2](../10-delivery-plan.md#phase-3-commit-gate), item 3.1). P3-01, P3-05.
3. **Game-log rows in phase 3.** Fixed in the spec, 9 December 2026: rows are also pushed for `user` writers that return one, and the router holds a table's pushes while its own write to it is in flight and skips the returned key ([05 §2](../05-commit-gate.md#2-client-database-shim), [§3.3](../05-commit-gate.md#33-pushes-against-table-lookups); [10 §2](../10-delivery-plan.md#phase-3-commit-gate) item 3.2). P3-04, P3-05.
4. **`db` allow-list contents.** Fixed in the spec, 9 December 2026: [13 §4.4.1](../13-access-control.md#441-targets-added-by-the-plan) now lists `read`, `user`, `maintenance` and the by-argument methods, with the table-prefix rule and type checks. P3-01.
5. **The facade's method list.** Fixed in the spec, 9 December 2026: the manifest test reads the facade as `openDatabase` leaves it, fork methods such as `getSeenAvatarsByOwner` included ([05 §1](../05-commit-gate.md#1-database-manifest); [appendix A §1.1](../appendix-a-database-methods.md#11-methods-the-fork-adds)). P3-01.
6. **Facades missing from 08 §3.** Fixed in the spec, 9 December 2026: [08 §3](../08-structure-and-tooling.md#3-the-upstream-contract) lists `logPendingFriendRequestImport`, the two dialog refs, the `tempAutoAccept` setters and `updateLocalFavoriteFriends`. P3-02, P3-06, P3-07, P3-10.
7. **Where the key-to-field table lives.** Fixed in the spec, 9 December 2026: `shared/protocol/settings-keys.ts`, with the apply code on each side ([05 §8.1](../05-commit-gate.md#81-to-the-server-the-key-to-field-table), [08 §1](../08-structure-and-tooling.md#1-layout)). P3-08, P3-10.
8. **Where the server keeps the temporary auto-accept list.** Fixed in the spec, 9 December 2026: a server-only config key, `VRCXHeadless_TempAutoAccept`, holding `{enabled, userIds, enabledAt}` ([05 §7.4](../05-commit-gate.md#74-the-temporary-auto-accept-list); [10 §2](../10-delivery-plan.md#phase-3-commit-gate) item 3.4). How long it lasts is D4, decided by the owner on 10 December 2026: a configurable number of hours, 12 by default. P3-06. See 13 below.
9. **`notification` between 2.5 and 3.4.** Fixed in the spec, 9 December 2026: 2.5 relays it raw and lists it as derived from 3.4, as open question P2-Q1 recommends ([05 §6](../05-commit-gate.md#6-relay-policy)). P3-06 builds the derived message.
10. **`VRCX_trustColor` as a whole-value setting.** Fixed in the spec, 9 December 2026: it is not on the whole-value list; its row is a single value marked "reset at start", and the settings-table test expects the reset ([05 §8.4](../05-commit-gate.md#84-concurrent-writes-to-whole-value-keys)). P3-10.
11. **Gate and `feed-dedup` order.** Fixed in the spec, 9 December 2026: the gate sits beneath `feed-dedup` ([05 §3.1](../05-commit-gate.md#31-on-the-server); [10 §2](../10-delivery-plan.md#phase-3-commit-gate) item 3.2). P3-04.
12. **`onceForRow` and `pipelineOnlyWrites`.** Fixed in the spec, 9 December 2026: removed in 3.2 only, and not listed again in [05 §9](../05-commit-gate.md#9-what-is-deleted). P3-05.
13. **`VRCXHeadless_TempAutoAccept` is missing from 13 §4.2's table** (open). [05 §7.4](../05-commit-gate.md#74-the-temporary-auto-accept-list) says the key is on [13 §4.2](../13-access-control.md#42-config-task-01c)'s list of server-only keys, but that table lists only today's keys (`VRCX_ServerSessionSecret` to `seen_avatars_backfill_cursor`). Suggested fix: add a row "`VRCXHeadless_TempAutoAccept`, `server/src/features/temp-auto-accept.ts` (from task 3.4)" to 13 §4.2, so 0.1c's test that every key the server writes is on the list covers it from P3-06.
