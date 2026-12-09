# 01. What is wrong today

Part of the [single-owner sync spec](README.md). This document describes current behaviour only. Evidence labels are defined in the README.

"Desktop client" means a desktop client in headless mode. In local mode, the default for a new install, the desktop is upstream's own app with its own database, and nothing here applies to it (AGENTS.md §1).

## 1. Who runs what

|                                              | Server                                     | Web client          | Desktop client                                                                                                      |
| -------------------------------------------- | ------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Upstream store graph                         | all of it (`server/src/app.ts`)            | all of it           | all of it                                                                                                           |
| Handles pipeline frames                      | yes, its own socket                        | yes, relayed frames | yes, relayed frames                                                                                                 |
| Polls VRChat (5-minute user, hourly friends) | yes (`src/stores/updateLoop.js:69-75`)     | no                  | no                                                                                                                  |
| Reads the game log                           | no                                         | no                  | yes (`client-desktop/shims/update-loop.ts`, chosen in headless mode by `update-loop-dispatch.js`; `src/App.vue:84`) |
| Knows whether the game is running            | no, always false (`src/stores/game.js:17`) | no                  | yes                                                                                                                 |
| Writes event-derived rows                    | yes                                        | yes, over RPC       | yes, over RPC                                                                                                       |
| Sends automatic replies to VRChat            | yes                                        | yes                 | yes                                                                                                                 |
| Settings in memory                           | values from server start                   | current             | current                                                                                                             |

## 2. Game-log data

### 2.1 Path

`Dotnet/LogWatcher.cs` tails VRChat's `output_log_*.txt` files and parses each line into an array `[file, timestamp, type, ...args]`. The desktop renderer polls `LogWatcher.GetLogLines()` once a second and passes each line to upstream's `addGameLogEvent` (`src/coordinators/gameLogCoordinator.js:496`). `addGameLogEntry` (`:134-447`) turns the line into state changes, alerts and a database write. The write is an RPC to the server.

```mermaid
sequenceDiagram
    participant G as VRChat log file
    participant L as LogWatcher (.NET)
    participant D as Desktop renderer
    participant S as Server
    G->>L: line appended
    D->>L: GetLogLines(), once a second
    L-->>D: parsed line, removed from the queue
    D->>D: addGameLogEntry updates state and raises the alert
    D->>S: RPC addGamelogJoinLeaveToDatabase
    alt server reachable
        S-->>D: stored row
        D->>D: row added to the Game Log table
    else server restarting or network down
        S--xD: error
        Note over D: Logged, not retried. The line has already left the queue.
    end
```

| Data                                         | Table and key                                                  | Built at                                                                          | Timestamp                                                         |
| -------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| World join                                   | `gamelog_location`, `UNIQUE(created_at, location)`             | `gameLogCoordinator.js:184-213`                                                   | log line                                                          |
| Player joined, left                          | `gamelog_join_leave`, `UNIQUE(created_at, type, display_name)` | `:214-266`                                                                        | log line                                                          |
| Everyone "left" at world change or game exit | same table                                                     | `src/coordinators/locationCoordinator.js:128-167`                                 | log line at world change; desktop clock at game exit (`:137-140`) |
| Portal                                       | `gamelog_portal_spawn`, `UNIQUE(created_at, display_name)`     | `:267-273`                                                                        | log line                                                          |
| Video URL                                    | `gamelog_video_play`, `UNIQUE(created_at, video_url)`          | `src/stores/gameLog/mediaParsers.js:15-83`, `src/stores/gameLog/index.js:253-267` | log line                                                          |
| Resource load                                | `gamelog_resource_load`, `UNIQUE(created_at, resource_url)`    | `:294-302`                                                                        | log line                                                          |
| Log event                                    | `gamelog_event`, `UNIQUE(created_at, data)`                    | `:381-391`                                                                        | log line                                                          |
| Notification recovered from the log          | `<account>_notifications`, primary key `id`                    | `src/stores/notification/gameLogNotifications.js:44-88` (fork overlay file)       | VRChat value                                                      |

Table definitions: `src/services/database/index.js:168-201`. Every insert is `INSERT OR IGNORE`, so a repeated line is harmless for rows.

### 2.2 Video URLs

A `video-play` line is skipped if the URL equals the last one (`gameLogCoordinator.js:277-287`). The desktop then unwraps known proxy hosts, extracts a YouTube id and, if the YouTube setting is on, asks the YouTube API for the title through the server's HTTP proxy (`src/stores/settings/advanced.js:654-686`). `setNowPlaying` inserts the row. A later `nowplaying` line can fill in a missing title with an `UPDATE ... WHERE id`, which needs the row id the insert returned (`src/stores/gameLog/index.js:223-231`).

### 2.3 Gaps

- **G1. A write that fails is dropped.** Game-log work runs on one promise chain whose only error handling is `.catch(console.error)` (`gameLogCoordinator.js:476-487`). The line has already left the .NET queue (`Dotnet/LogWatcher.cs:324-332`). Neither RPC transport retries (`client-web/shims/rpc-client.ts`, `src-electron/serverConnection.js:984-1012`, a fork overlay file). A server restart or a network drop while VRChat is running loses every row in that interval.
- **G2. Holes stay.** No replay position is stored. At start-up the client asks the database for the newest row in each of six `gamelog_*` tables and uses the latest (`src/services/database/gameLog.js:1134-1164`). Any later write moves that point past a hole, including rows other processes stamp with their own clock. Lines in the same second as that point are skipped (`LogWatcher.cs:215`).
- **G3. One day at most.** If the newest row is more than 24 hours old, the replay point is "now" and nothing is replayed (`gameLog.js:1134-1164`). This is upstream behaviour.
- **G4. Two writers for world joins.** On a pipeline `user-location` frame, `runSetCurrentUserLocationFlow` writes a `gamelog_location` row stamped `new Date()` whenever `gameStore.isGameRunning` is false and the newest stored row has a different location (`src/services/websocket.js:395-407`; `runSetCurrentUserLocationFlow`, `locationCoordinator.js:66`, which writes at `:90-118`). That flag is always false on the server and in web clients. The check is a read followed, after two awaits, by a write, in several processes at once. The server's duplicate filter does not cover this method. _Inferred:_ a Quest user, or a user whose desktop client is closed, gets one row per process; a desktop user gets a second row whenever the pipeline frame beats the log line. [Appendix C](appendix-c-queries.md) has a query that shows it.
- **G5. Game-exit rows cannot be rebuilt.** When the game closes, `runLastLocationResetFlow` writes a "left" row for every player it remembers, with the desktop's clock (`locationCoordinator.js:137-157`). These are not in the log. The bulk insert rejects as a whole on its first failure, and the flow does not run again because the game-running flag has already flipped (`src/coordinators/gameCoordinator.js:83`).
- **G6. Row content depends on the desktop.** The user id for a display name comes from the desktop's cache (`gameLogCoordinator.js:155-160`). The video title depends on the desktop's request succeeding. Two desktops on different builds can write different rows for the same line.
- **G7. A start-up replay stops at the first failure.** The replay is one queued task that loops over every line (`gameLogCoordinator.js:539-547`). One rejected write ends the task, and the rest of that batch is never processed.
- **G8. The server is blind to the device.** No code path gives the server the game-log lines or the game-running flag. The comment at `server/src/globals.ts:437-446` says the server reaches `LogWatcher.Get()` through the agent, but no server code calls it. Consequences:
  - Auto Change Status cannot work. Its timer runs only on the server (`src/stores/updateLoop.js:115`), and it returns unless the game is running and the player list is not empty (`src/coordinators/userCoordinator.js:1084-1087`).
  - Discord presence is driven by the server through the agent every three seconds and falls back to the API location (`src/stores/settings/discordPresence.js:133-147`). The desktop's own loop does not run it.
  - The server judges "Game Closed" and "Outside VR" as always true (§5).
  - The fork carries two compensations: the Current Instance snapshot, which the desktop publishes through a settings key (`src/stores/currentInstance.js`), and `server/src/shims/clock.ts`.

## 3. Feed, friend log and the Refresh burst

```mermaid
sequenceDiagram
    participant V as VRChat
    participant S as Server
    participant W as Web client
    participant D as Desktop client
    V->>S: pipeline frame, friend changed world
    S->>S: diff against own replica, stamp with own clock
    S->>S: INSERT feed_gps
    S-->>W: same frame, relayed
    S-->>D: same frame, relayed
    W->>W: diff against own replica, stamp with own clock
    W->>S: RPC addGPSToDatabase
    D->>D: diff against own replica, stamp with own clock
    D->>S: RPC addGPSToDatabase
    Note over S: feed-dedup compares each write with what it remembers
```

- **Every process derives the same rows.** Feed rows and friend-log rows come from a diff between an incoming user object and the process's own cached copy (`src/coordinators/userEventCoordinator.js:24-135`). Each row is stamped with that process's clock (`:121`).
- **The tables cannot reject a duplicate.** The five feed tables and `friend_log_history` have no unique key, so their `INSERT OR IGNORE` never ignores anything (`src/services/database/index.js:69-81`, `:132`).
- **The only protection is in memory.** `server/src/feed-dedup.ts` treats a second write as a repeat if it comes from the same caller within 10 seconds or from another caller within 30 minutes (`:73`, `:79`). Duplicates are matched per client, from the `X-Vrcx-Client` header (`server/src/rpc-caller.ts`). Besides the five feed writers it wraps `addFriendLogHistory` and `groupChange` notifications. The memory is empty after a restart. _Audit:_ DB-2 and REL-1.
- **Stopping the client write was tried and withdrawn.** `client-web/shims/database.ts:58-75` has an allow-list of writes a client skips, and `client-desktop/shims/database.ts:36-53` the same. It was emptied on 5 October 2026: upstream adds a row to the Feed table only when the write returns it, so a client that skipped the write never showed the entry. Nothing pushes committed rows to clients.
- **Synthetic notifications have random ids.** A `groupChange` notification gets `Math.random()` as its id in each process (`src/coordinators/groupCoordinator.js:192`), so the primary key cannot collapse them.
- **Each process fetches and stores the avatar on every avatar change.** `addAvatarToHistory` is not gated on the game running.

### The Refresh burst

Pressing Refresh in a client fetches every friend and applies each one (`src/views/Sidebar/Sidebar.vue:25`, `src/coordinators/friendSyncCoordinator.js:81-91`, `src/api/friend.ts:59`). If the client's replica is stale, each difference becomes a feed row stamped at the moment of the click. The main cause of a stale replica is that only the server polls, and what it learns is not relayed.

Upstream runs the same refresh by itself when its socket reconnects after an unexpected close (`src/services/websocket.js:76-98`). Since 39a464bc the server closes client streams with 1012 when it shuts down (`server/src/http-server.ts:730`), which upstream treats as unexpected, and since deb73866 the web client reconnects its stream like the desktop (`client-web/bootstrap.ts:72`, `:76`). Before those fixes a client stayed stale after a server restart; now it catches up. _Inferred:_ the catch-up is the same burst, run by every connected client after every server restart. The server's duplicate filter has just restarted with an empty memory, so it removes none of the repeats.

The burst writes real rows. When the server recorded the same change more than 30 minutes earlier, the row is a duplicate. When the client is several steps behind, the row describes a transition that never happened.

Refresh also leaves upstream's "friends loaded" flag set (`src/stores/friend.js:542-563`), so nothing mutes alerts while it runs. _Inferred:_ each difference can raise a toast or overlay alert as well as a row.

## 4. Automatic replies run in every process

`handlePipelineNotification` is called for every pipeline `notification` frame in every process (`src/services/websocket.js:213-222`). It has no lock, no "already answered" check and no table lookup before sending (`src/stores/notification/index.js:297-407`).

- **Auto-decline friend request.** Each process with the setting on sends the decline (`:299-301`).
- **Auto-accept invite request.** Each process fetches the world, sends the invite, then hides the notification (`:371-407`). A process with no game-log location falls back to the API location (`:313-323`), so the server and web clients send as well as the desktop.
- Each process decides with its own settings and its own idea of the current location, so they can also disagree.

Other costs of the same shape:

- Every client start fetches the whole friends list, favourites, groups and notifications from VRChat through the server.
- **The old-print clean-up runs in every process, and it deletes.** It runs at login (`src/stores/gallery.js:112-128`) and again on every pipeline `content-refresh` frame for a print with `actionType` `created` (`src/services/websocket.js:489-491`), which every process handles. With "auto-delete old prints" on, each process works out which prints are over the limit and sends its own delete (`gallery.js:582-623`), and each raises its own "Old print automatically deleted" toast.
- Every process looks up each unknown player.

Every process also sends these automatic GET requests for the same event. They change nothing at VRChat, but each costs a request against the account's rate limit:

| Request                                               | Sent when                                                                                       | Where                                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `getFriendStatus`                                     | a friend is added or removed                                                                    | `src/coordinators/friendRelationshipCoordinator.js:196`, `:432`                 |
| `getAvatar`, then `addAvatarToHistory` writes the row | the current user's avatar changes; not gated on the game running                                | `src/coordinators/avatarCoordinator.js:195-208`, `userSessionCoordinator.js:27` |
| `getPublicProfile`, through `refreshStaleUserProfile` | any user update for a user whose stored profile is more than a day old                          | `src/coordinators/userCoordinator.js:146-163`, from `:652`                      |
| instance fetch                                        | a notification names an instance the process has not cached, for the instance name on an invite | `src/stores/notification/index.js:235-244`                                      |

The plan's rule covers only requests that change something, such as the replies and the print deletes above. Automatic GETs, these and the start-up fetches and unknown-player lookups, may still run in several processes after it ([05](05-commit-gate.md) §7.1 lists them).

## 5. Outputs and the agent channel

When a desktop is attached, the server forwards every native call its store graph makes to that desktop (`server/src/globals.ts:347-402`). The desktop renderer makes the same calls itself.

- **Double overlay alerts.** XSOverlay, OVR Toolkit and VR overlay alerts are gated by a condition on game state (`src/stores/notification/index.js:919-931`). The server evaluates it with "game closed, SteamVR off". _Inferred:_ with the overlay setting on "Always", "Outside VR" or "Game Closed", the server fires the alert through the agent and the desktop fires it too. With the default "Game Running" only the desktop fires.
- **Competing wrist feeds.** The server and the desktop each send whole wrist-feed snapshots into the same .NET queue.
- **Replay.** The last arguments of three state setters (`Discord.SetAssets`, `Discord.SetActive`, `AppApi.SetVR`) are re-sent to each newly attached agent (`REPLAYED_AGENT_METHODS`, `server/src/globals.ts:311-320`). Until 5e8101a9 every forwarded method was replayed, including one-shot calls such as `GetLaunchCommand` (`Dotnet/AppApi/Common/AppApiCommon.cs:86-91`); _audit_ SEC-8 is fixed by that commit.
- **One agent.** A second desktop replaces the first (`server/src/agent.ts:75`), and each reconnects every five seconds (`src-electron/serverConnection.js:251-310`, a fork overlay file).

Fixed since this spec was first drafted: the server had no `window.electron`, so a desktop-toast setting of "Always", "Outside VR" or "Game Closed" made it throw part-way through handling a notification. Since 4e21ab51 it has an inert one (`server/src/globals.ts:598-623`).

## 6. Settings

- **The server runs on start-up values.** Each settings store reads its keys once, in a private function, at store set-up (for example `src/stores/settings/general.js:47-152`). A client's settings write is stored and relayed to other clients (`server/src/http-server.ts:536-546` and `server/src/config-sync.ts`, called only from the RPC path at `http-server.ts:1022`). Nothing applies it to the server's stores. Turning on auto-accept, Auto Change Status or the YouTube lookup in a client takes effect on the server at its next restart.
- **Other clients are told to reload.** `client-web/shims/config-sync.ts:60-65` shows "Settings were changed in another VRCX window" unless a hand-written entry handles the key.
- **Reads are one request per key.** There are 212 `configRepository.get*` call sites in `src/stores`. The client shim caches each value after its first read.
- **A stale cache overwrites newer values.** _Audit:_ DB-7.

## 7. SQLite on the event loop

`node:sqlite` is synchronous and runs on the server's only thread. `server/src/shims/sqlite-pacer.ts` slices long runs of statements into 50 ms pieces, which bounds a stall and does not remove it. A single slow statement still blocks. _Audit:_ REL-8 measured ordinary dashboard reads holding the loop for 0.4 to 1.9 seconds each, and one unbounded read holding it for 12.8 seconds while returning 482 MB.

A blocked loop also causes false network errors, because Node gives each address 250 ms to connect (AGENTS.md §3.7).

Many facade methods neither await nor return their SQL promise, so the RPC reports success whatever the write did. This covers every notification write, all friend-log writes, the game-log deletes, memos for worlds and avatars, and all favourite and cache writes.

## 8. Transport

- The stream is a subclass of the global `WebSocket` on the server (`server/src/pipeline-relay.ts`), a second subclass in the web client and a fake socket in the desktop renderer. Internal frames are told apart by a substring match on the raw text (`client-web/shims/stream-frames.ts:40`).
- There is no heartbeat and no limit on what the server buffers for a client that stops reading. _Audit:_ REL-10.
- Client shims import server files directly (`client-web/shims/rpc-client.ts:12`, `client-desktop/shims/agent-rpc.ts:28`).

### Exposure through RPC today

Any signed-in client can read the server's VRChat session and its own secrets over `/api/rpc`. A signed-in client is any browser or desktop that has passed the server's TOTP or OIDC login. The session lets it act as the account at VRChat without the server.

**Severity: low, as defence in depth.** Everyone who can sign in is the account's owner. The session cookie is `SameSite=Strict` (`server/src/http-server.ts:304`), Vue escapes rendered text and nothing in `vrcx/src` or `overlay/src` uses `v-html`, and a desktop in local mode has no RPC channel. So the items below matter only if something already runs script in a client, such as a compromised dependency or a hostile web bundle: that script could then reach the server's secrets and, through the update repository, native code on every desktop. [13](13-access-control.md) §1.3 has the threat model.

- **`webapi` exposes every method of the WebApi shim** (`server/src/rpc.ts:48`). That includes `GetCookies`, `SetCookies` and `ClearCookies` (`server/src/shims/webapi.ts:107-118`): `GetCookies` returns the whole cookie jar, VRChat's `auth` cookie included, in `WebApi.cs`'s format. `Execute` sends any method to any URL from the server's own network, applies the server's cookie jar for that URL's host, and follows redirects (`webapi.ts:78-92`, `:149-221`).
- **`config` reads and writes any key** (`rpc.ts:47`). That includes `VRCX_ServerSessionSecret` and `VRCX_ServerTotpSecret` (`server/src/http-auth.ts:59-60`), which sign and issue every client session; `VRCX_ServerApiKeys`, the external API's key records (`server/src/api-keys.ts:27`); and `savedCredentials`, which holds the VRChat password in plain text when no primary password is set, and the session cookies (written by `updateStoredUser`, `src/stores/auth.js:388-411`; AGENTS.md §7). A write to one of them is also relayed to every other client (`server/src/config-sync.ts`). The server already lists the first three as server-owned (`SERVER_OWNED_CONFIG_KEYS`, `server/src/db-import.ts:37`), but only the database import uses that list.
- **Only `db` filters methods** (`rpc.ts:131-139`, `server/src/rpc-db-policy.ts`). Every other target checks only that the method exists and is not on `Object.prototype` (`rpc.ts:118-130`).
- **The `db` target can be used to inject SQL.** Its policy filters method names, not arguments. `initUserTables(userId)` sets the table prefix that every per-user query interpolates, stripping only `-` and `_` from its argument (`src/services/database/index.js:61-66`); `getAllUserStats` quotes user ids without escaping them (`src/services/database/gameLog.js:477-490`); `setFriendLogCurrentArray` interpolates `friendNumber` as it comes (`src/services/database/friendLogCurrent.js:47`); `getAvatarHistory` quotes `currentUserId` without escaping it and puts `limit` into its `LIMIT` clause as it comes (`src/services/database/avatarFavorites.js:75-94`). A client that sends `initUserTables('configs /*')` and then `getFriendLogCurrent()` gets every row of the `configs` table back, the secrets and `savedCredentials` included; with `'cookies /*'` it gets the VRChat cookie jar. The same call repoints the server's own data layer at the injected prefix, and `initUserTables` with another account's id switches the server to that account's tables. So the `config` rules alone would not protect the secrets.
- **No request checks where it came from.** The session cookie is `SameSite=Strict` (`server/src/http-server.ts:304`), but no handler reads `Origin` or `Content-Type` before acting on a cookie-authenticated POST (`http-server.ts:1013-1026`). A revoked session is refused from then on, but the list of revoked sessions is held in memory only (`server/src/http-auth.ts:47-53`, `:73-74`), and a socket the session already opened stays open. `POST /api/session/refresh` returns a new bearer token in its body (`http-server.ts:949-957`) and reads the session with `readSessionToken`, which accepts the cookie as well as the `Authorization` header (`server/src/http-auth.ts:242-248`), so a browser session can be traded for a bearer token.
- **The caches trust a response's path, not its host.** The user cache and the entity cache store a response if its path looks like a VRChat user, world, avatar or group endpoint (`server/src/user-cache.ts:116-141`, `server/src/entity-cache.ts:158-180`). They read the request's URL, not the final one, and do not check the host. A client can call `Execute` on a host it controls with a path such as `/api/1/users/usr_…` and plant any user or world it likes. The public API then serves that entry as VRChat's (`server/src/public-api.ts`). The Discord-id table is filled from any host's response in the same way (`server/src/shims/webapi.ts:232-235` → `server/src/discord-ids.ts`), and the public API serves those ids too.
- **The VRChat session token reaches clients.** A client's `GET <endpoint>/auth` through `Execute` returns the VRChat session token, and each call can rotate the token the server's own pipeline uses (`src/services/websocket.js:47-55`). [13](13-access-control.md) §1 has the detail.
- **A client chooses what every desktop installs.** `VRCX_forkUpdateRepo` is an ordinary config key any client can write. Unless the operator sets `VRCX_UPDATE_REPO`, the server answers `/api/update-info` and the `update` RPC from it (`resolveRepo`, `server/src/update-release.ts:87-105`) and installs and serves that repository's web bundle to every client (`server/src/web-bundle.ts:549`). The desktop updater reads `/api/update-info` before any window exists and installs the answer without a click (`overlay/src-electron/forkUpdater.js:295`), and its download guard accepts a custom repository whenever the server connection is https or loopback (`overlay/src-electron/updateDownloadGuard.js:18-21`). So one client's write makes every desktop install another repository's `.exe` or AppImage at its next launch. The release's own digest is the only check, and it comes from the same release.

The fork's own clients need little of this. Both client shims call only `webapi.Execute`; their `GetCookies`, `SetCookies` and `ClearCookies` are local no-ops (`client-web/shims/webapi-target.ts:40-44`, and the same in `client-desktop/shims/webapi-target.ts`). But clients do use `Execute` for hosts other than VRChat's (the YouTube title lookup, §2.2), and upstream's code reads many config keys at start-up, `savedCredentials` among them. A fix must therefore be an allow-list built from every legitimate call, not a block-list.

Phase 0 fixes this, ordered by dependency rather than urgency: per-target method allow-lists (`webapi` takes `Execute` only); for the `db` target, a new upstream patch that binds the values these methods put into SQL text (`patches/security/parameterise-user-queries.patch`, offered upstream), a table prefix taken only from a user id the server confirms, type checks on the same arguments as a second layer, and a fail-closed scan that no method argument reaches SQL text except through the prefix; server-only config keys, `savedCredentials` redacted on read (the password replaced by a placeholder the server completes when it sends the login) and merged on write, one read path for every config value a client sees, `/auth` answered by the server itself, an `Execute` policy that refuses metadata and link-local addresses and the server's own ports on loopback, checked on the address connected to at every hop through an `undici` dispatcher (a new server dependency), with private and loopback ranges refused only when the operator sets `VRCX_RPC_BLOCK_PRIVATE=1`, update answers and bundles only from the default repository or the operator's, and `VRCX_forkUpdateRepo` read-only for clients (task 0.1); the VRChat-host rule for the caches and the Discord-id table (0.2); and the `Origin`/`Content-Type` rule, revocations kept across restarts, sockets closed with `4005` when their session is revoked or expires, and `/api/session/refresh` and `PUT /api/import` reading only the `Authorization` header (0.4, [13](13-access-control.md) §4.7). The device endpoints that phase 4 adds read only that header too (4.1, §4.8). [13-access-control.md](13-access-control.md) has the detail, every legitimate call it must keep working, and the tests.

## 9. Tooling

Most of the gaps found in the first draft have been closed on `main` since: lint fails a pull request (`fork-format.yaml`), fork code is formatted and format-checked (`oxfmt.config.mts` skips only `vrcx/`), type-checked with `tsc -p .` in CI (`ci.yaml`), and held to coverage floors (`scripts/coverage.mts`, but see the first row below); the image installs from the lockfile (`server/Dockerfile:41-44`), and the root and `server/package.json` share one Node range. Local git hooks run the same checks before a commit or push (`scripts/git-hooks.mts`). What remains:

| Gap                                                                                                                                                                                                                                                                                                                      | Where                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Coverage does not measure the fork's TypeScript. The server suite's include list names only `*.js` files, so since the move to TypeScript it measures `vrcx/src/plugins/interopApi.js` alone. The changed-lines check counts only files a report lists, so it skips every `.ts` change without a word. Fixed in task 0.5 | `scripts/coverage.mts:40-47`; `scripts/check-coverage-delta.mts` header |
| The lint config has no block for `server/**`                                                                                                                                                                                                                                                                             | `oxlint.config.mts` overrides                                           |
| Type checking is loose                                                                                                                                                                                                                                                                                                   | `tsconfig.json`: `strict` off, `noImplicitAny` off                      |
| No boundary rules, no dead-code check                                                                                                                                                                                                                                                                                    | none configured                                                         |
| The dependency check compares versions only                                                                                                                                                                                                                                                                              | `server/scripts/check-deps.ts`. _Audit:_ FORK-11                        |

One release gap sits beside these. The server serves an installed web bundle before the one baked into its image, whatever MINOR the installed one is for (`getWebClientRoots()`, `server/src/web-bundle.ts:106-121`). A newer bundle replaces it only when a release check finds a PATCH for the server's own MINOR (`shouldApplyWebBundle`, `:176-198`). After a redeploy to a new MINOR, or a rollback to an older one, browsers keep getting the old MINOR's bundle until such a release exists. Today that serves a client built for another server version. Under this plan every MINOR bumps the protocol version (task 0.14), so the server would refuse those browsers. Task 0.6 makes `getWebClientRoots()` skip an installed bundle whose MAJOR.MINOR differs from the server's, and one whose version is unknown: a state file that cannot be read leaves a bundle on disk with no tag (`readInstalledWebBundle()`, `web-bundle.ts:84-99`). It skips `previous/` with it, since that folder's chunks belong to the same bundle line. The server then serves the image's bundle until an update check installs one of its own MINOR.

For scale: `server/src` is about 12,400 lines of TypeScript in 58 files including its shims, `client-web` and `client-desktop` together about 2,300, and the server suite has 61 test files.
