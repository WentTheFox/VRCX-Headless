# 01. What is wrong today

Part of the [single-owner sync spec](README.md). This document describes current behaviour only. Evidence labels are defined in the README.

## 1. Who runs what

| | Server | Web client | Desktop client |
|---|---|---|---|
| Upstream store graph | all of it (`server/src/app.js`) | all of it | all of it |
| Handles pipeline frames | yes, its own socket | yes, relayed frames | yes, relayed frames |
| Polls VRChat (5-minute user, hourly friends) | yes (`src/stores/updateLoop.js:69-75`) | no | no |
| Reads the game log | no | no | yes (`client-desktop/shims/update-loop.js`, `src/App.vue:84`) |
| Knows whether the game is running | no, always false (`src/stores/game.js:17`) | no | yes |
| Writes event-derived rows | yes | yes, over RPC | yes, over RPC |
| Sends automatic replies to VRChat | yes | yes | yes |
| Settings in memory | values from server start | current | current |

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

| Data | Table and key | Built at | Timestamp |
|---|---|---|---|
| World join | `gamelog_location`, `UNIQUE(created_at, location)` | `gameLogCoordinator.js:184-213` | log line |
| Player joined, left | `gamelog_join_leave`, `UNIQUE(created_at, type, display_name)` | `:214-266` | log line |
| Everyone "left" at world change or game exit | same table | `src/coordinators/locationCoordinator.js:128-167` | log line at world change; desktop clock at game exit (`:137-140`) |
| Portal | `gamelog_portal_spawn`, `UNIQUE(created_at, display_name)` | `:267-273` | log line |
| Video URL | `gamelog_video_play`, `UNIQUE(created_at, video_url)` | `src/stores/gameLog/mediaParsers.js:15-83`, `src/stores/gameLog/index.js:253-267` | log line |
| Resource load | `gamelog_resource_load`, `UNIQUE(created_at, resource_url)` | `:294-302` | log line |
| Log event | `gamelog_event`, `UNIQUE(created_at, data)` | `:381-391` | log line |
| Notification recovered from the log | `<account>_notifications`, primary key `id` | `src/stores/notification/index.js:275-319` | VRChat value |

Table definitions: `src/services/database/index.js:168-201`. Every insert is `INSERT OR IGNORE`, so a repeated line is harmless for rows.

### 2.2 Video URLs

A `video-play` line is skipped if the URL equals the last one (`gameLogCoordinator.js:277-287`). The desktop then unwraps known proxy hosts, extracts a YouTube id and, if the YouTube setting is on, asks the YouTube API for the title through the server's HTTP proxy (`src/stores/settings/advanced.js:654-686`). `setNowPlaying` inserts the row. A later `nowplaying` line can fill in a missing title with an `UPDATE ... WHERE id`, which needs the row id the insert returned (`src/stores/gameLog/index.js:223-231`).

### 2.3 Gaps

- **G1. A write that fails is dropped.** Game-log work runs on one promise chain whose only error handling is `.catch(console.error)` (`gameLogCoordinator.js:476-487`). The line has already left the .NET queue (`Dotnet/LogWatcher.cs:324-332`). Neither RPC transport retries (`client-web/shims/rpc-client.js`, `src-electron/main.js:1033-1061`). A server restart or a network drop while VRChat is running loses every row in that interval.
- **G2. Holes stay.** No replay position is stored. At start-up the client asks the database for the newest row in each of six `gamelog_*` tables and uses the latest (`src/services/database/gameLog.js:1134-1164`). Any later write moves that point past a hole, including rows other processes stamp with their own clock. Lines in the same second as that point are skipped (`LogWatcher.cs:215`).
- **G3. One day at most.** If the newest row is more than 24 hours old, the replay point is "now" and nothing is replayed (`gameLog.js:1134-1164`). This is upstream behaviour.
- **G4. Two writers for world joins.** On a pipeline `user-location` frame, `runSetCurrentUserLocationFlow` writes a `gamelog_location` row stamped `new Date()` whenever `gameStore.isGameRunning` is false and the newest stored row has a different location (`src/services/websocket.js:395-407`, `locationCoordinator.js:66-113`). That flag is always false on the server and in web clients. The check is a read followed, after two awaits, by a write, in several processes at once. The server's duplicate filter does not cover this method. *Inferred:* a Quest user, or a user whose desktop client is closed, gets one row per process; a desktop user gets a second row whenever the pipeline frame beats the log line. [Appendix C](appendix-c-queries.md) has a query that shows it.
- **G5. Game-exit rows cannot be rebuilt.** When the game closes, `runLastLocationResetFlow` writes a "left" row for every player it remembers, with the desktop's clock (`locationCoordinator.js:137-157`). These are not in the log. The bulk insert rejects as a whole on its first failure, and the flow does not run again because the game-running flag has already flipped (`src/coordinators/gameCoordinator.js:83`).
- **G6. Row content depends on the desktop.** The user id for a display name comes from the desktop's cache (`gameLogCoordinator.js:155-160`). The video title depends on the desktop's request succeeding. Two desktops on different builds can write different rows for the same line.
- **G7. A start-up replay stops at the first failure.** The replay is one queued task that loops over every line (`gameLogCoordinator.js:539-547`). One rejected write ends the task, and the rest of that batch is never processed.
- **G8. The server is blind to the device.** No code path gives the server the game-log lines or the game-running flag. The comment at `server/src/globals.js:457-466` says the server reaches `LogWatcher.Get()` through the agent, but no server code calls it. Consequences:
  - Auto Change Status cannot work. Its timer runs only on the server (`src/stores/updateLoop.js:115`), and it returns unless the game is running and the player list is not empty (`src/coordinators/userCoordinator.js:1084-1087`).
  - Discord presence is driven by the server through the agent every three seconds and falls back to the API location (`src/stores/settings/discordPresence.js:133-147`). The desktop's own loop does not run it.
  - The server judges "Game Closed" and "Outside VR" as always true (§5).
  - The fork carries two compensations: the Current Instance snapshot, which the desktop publishes through a settings key (`src/stores/currentInstance.js`), and `server/src/shims/clock.js`.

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
- **The only protection is in memory.** `server/src/feed-dedup.js` treats a second write as a repeat if it comes from the same caller within 10 seconds or from another caller within 30 minutes (`:75`, `:81`). The memory is empty after a restart. *Audit:* DB-2 and REL-1.
- **Stopping the client write was tried and withdrawn.** `client-web/shims/database.js` has an allow-list of writes a client skips. It was emptied on 5 October 2026: upstream adds a row to the Feed table only when the write returns it, so a client that skipped the write never showed the entry. Nothing pushes committed rows to clients.
- **Synthetic notifications have random ids.** A `groupChange` notification gets `Math.random()` as its id in each process (`src/coordinators/groupCoordinator.js:192`), so the primary key cannot collapse them.
- **Each process fetches and stores the avatar on every avatar change.** `addAvatarToHistory` is not gated on the game running.

### The Refresh burst

Pressing Refresh in a client fetches every friend and applies each one (`src/views/Sidebar/Sidebar.vue:25`, `src/coordinators/friendSyncCoordinator.js:81-91`, `src/api/friend.ts:59`). If the client's replica is stale, each difference becomes a feed row stamped at the moment of the click. Three causes make a replica stale:

1. Only the server polls, and what it learns is not relayed.
2. The server closes streams with code 1001 on shutdown (`server/src/http-server.js:610`). Upstream treats 1000 and 1001 as a graceful close and skips its catch-up refresh on reconnect (`src/services/websocket.js:77-98`).
3. The web client never arms its reconnect. `client-web/bootstrap.js:72` wires `reconnector.onOpen()` only. The desktop wires both (`client-desktop/shims/pipeline-relay.js:80`, `:94`). Refresh happens to repair the stream, because it ends with `reconnectWebSocket()`.

The burst writes real rows. When the server recorded the same change more than 30 minutes earlier, the row is a duplicate. When the client is several steps behind, the row describes a transition that never happened.

Refresh also leaves upstream's "friends loaded" flag set (`src/stores/friend.js:542-563`), so nothing mutes alerts while it runs. *Inferred:* each difference can raise a toast or overlay alert as well as a row.

## 4. Automatic replies run in every process

`handlePipelineNotification` is called for every pipeline `notification` frame in every process (`src/services/websocket.js:213-222`). It has no lock, no "already answered" check and no table lookup before sending (`src/stores/notification/index.js:368-478`).

- **Auto-decline friend request.** Each process with the setting on sends the decline (`:370-372`).
- **Auto-accept invite request.** Each process fetches the world, sends the invite, then hides the notification (`:442-478`). A process with no game-log location falls back to the API location (`:384-394`), so the server and web clients send as well as the desktop.
- Each process decides with its own settings and its own idea of the current location, so they can also disagree.

Other costs of the same shape:

- Every client start fetches the whole friends list, favourites, groups and notifications from VRChat through the server.
- Every process runs the old-print clean-up at login.
- Every process looks up each unknown player.

## 5. Outputs and the agent channel

When a desktop is attached, the server forwards every native call its store graph makes to that desktop (`server/src/globals.js:363-422`). The desktop renderer makes the same calls itself.

- **Double overlay alerts.** XSOverlay, OVR Toolkit and VR overlay alerts are gated by a condition on game state (`src/stores/notification/index.js:990-1002`). The server evaluates it with "game closed, SteamVR off". *Inferred:* with the overlay setting on "Always", "Outside VR" or "Game Closed", the server fires the alert through the agent and the desktop fires it too. With the default "Game Running" only the desktop fires.
- **Competing wrist feeds.** The server and the desktop each send whole wrist-feed snapshots into the same .NET queue.
- **A server-side throw.** `window.electron` does not exist on the server. *Inferred:* if the desktop-toast setting the server read at start is "Always", "Outside VR" or "Game Closed", `desktopNotification` throws. With notification images off the throw is synchronous: it skips the shared feed, the in-memory table and `handlePipelineNotification` for that notification on the server.
- **Replay.** The last arguments of every forwarded method are kept for the life of the process and re-sent to each newly attached agent (`globals.js:375-384`). That includes one-shot calls: the last overlay alert, and `GetLaunchCommand`, which returns and clears a pending launch command on the device (`Dotnet/AppApi/Common/AppApiCommon.cs:86-91`). *Audit:* SEC-8.
- **One agent.** A second desktop replaces the first, and each reconnects every five seconds (`src-electron/main.js:506-565`).

## 6. Settings

- **The server runs on start-up values.** Each settings store reads its keys once, in a private function, at store set-up (for example `src/stores/settings/general.js:47-152`). A client's settings write is stored and relayed to other clients (`server/src/http-server.js:414-415`, called only from the RPC path at `:853`). Nothing applies it to the server's stores. Turning on auto-accept, Auto Change Status or the YouTube lookup in a client takes effect on the server at its next restart.
- **Other clients are told to reload.** `client-web/shims/config-sync.js:60-65` shows "Settings were changed in another VRCX window" unless a hand-written entry handles the key.
- **Reads are one request per key.** There are 212 `configRepository.get*` call sites in `src/stores`. The client shim caches each value after its first read.
- **A stale cache overwrites newer values.** *Audit:* DB-7.

## 7. SQLite on the event loop

`node:sqlite` is synchronous and runs on the server's only thread. `server/src/shims/sqlite-pacer.js` slices long runs of statements into 50 ms pieces, which bounds a stall and does not remove it. A single slow statement still blocks. *Audit:* REL-8 measured ordinary dashboard reads holding the loop for 0.4 to 1.9 seconds each, and one unbounded read holding it for 12.8 seconds while returning 482 MB.

A blocked loop also causes false network errors, because Node gives each address 250 ms to connect (AGENTS.md §3.7).

Many facade methods neither await nor return their SQL promise, so the RPC reports success whatever the write did. This covers every notification write, all friend-log writes, the game-log deletes, memos for worlds and avatars, and all favourite and cache writes.

## 8. Transport

- The stream is a subclass of the global `WebSocket` on the server (`server/src/pipeline-relay.js`), a second subclass in the web client and a fake socket in the desktop renderer. Internal frames are told apart by a substring match on the raw text (`client-web/shims/stream-frames.js:43`).
- The web and desktop wiring differ (§3, cause 3).
- There is no heartbeat and no limit on what the server buffers for a client that stops reading. *Audit:* REL-10.
- Client shims import server files directly (`client-web/shims/rpc-client.js:12`, `client-desktop/shims/agent-rpc.js:28`).

## 9. Tooling

| Gap | Where |
|---|---|
| Lint cannot fail a pull request | `.github/workflows/ci.yaml:27`, `continue-on-error: true` |
| Fork code is not formatted or format-checked | `package.json`: `format` covers `src src-electron` only |
| Fork code is not type-checked, and no workflow runs a type check | `tsconfig.checkjs.json` includes `src/**` and `src-electron/**`; no `typecheck` step in `.github/workflows` |
| The lint config has no block for `server/**` | `oxlint.config.mts` overrides |
| The container does not install what was tested | `server/Dockerfile:34`: `pnpm install --prod --no-frozen-lockfile` from `server/package.json` |
| Two engine ranges | `server/package.json` says Node `>=22.5.0`, the root says `>=24.15.0` |
| No coverage threshold, no boundary rules, no dead-code check | none configured |
| The dependency check compares versions only | `server/scripts/check-deps.js`. *Audit:* FORK-11 |

For scale: `server/src` is about 11,200 lines of JavaScript including its shims, `client-web` and `client-desktop` together about 2,800, and the server suite has 46 test files.
