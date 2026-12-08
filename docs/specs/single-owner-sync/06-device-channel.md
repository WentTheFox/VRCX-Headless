# 06. Device channel

Part of the [single-owner sync spec](README.md). This document specifies how a desktop client sends game-log lines and game state to the server, how the server turns them into rows, and how the server keeps track of a game session it cannot see directly.

```mermaid
sequenceDiagram
    participant L as LogWatcher (.NET)
    participant R as Device reader
    participant U as Upstream stores on the desktop
    participant S as Server ingest
    participant C as All clients
    L-->>R: parsed line
    R->>U: the same line, for local state, overlay and alerts
    R->>R: append to the outbox
    R->>S: POST events, numbered
    S->>S: addGameLogEntry, INSERT, advance the cursor
    S-->>R: acknowledged up to n
    S-->>C: row
```

The desktop still runs upstream's game-log flow, so its own state, overlay and alerts are immediate and unchanged. Its database writes are dropped by the commit gate ([05](05-commit-gate.md) §2). The server runs the same flow on the same lines and is the one that writes.

## 1. Events

A device sends one ordered stream. Each event has a number `n` that rises by one within a stream.

| Kind | Content | Source |
|---|---|---|
| `log` | one parsed line `[file, dt, type, ...args]`, and a `replay` flag | `LogWatcher.GetLogLines()` (live) and `LogWatcher.Get()` (replay) |
| `notification-log` | one parsed notification line | `LogWatcher.GetNotificationLog()` (fork-added) |
| `state` | `gameRunning`, `steamVRRunning`, the device time `at`, and an `initial` flag | the one-second loop |

A *stream* is one outbox. It has a random id and its own numbering from 1, and it survives a restart of the desktop client. A new stream starts only when the outbox is discarded (§3).

## 2. Endpoints

| Request | Body | Reply |
|---|---|---|
| `POST /api/device/hello` | `deviceId`, `name`, `platform`, `stream`, `gameRunning`, `steamVRRunning` | `seat`, `cursor`, `lastN` |
| `POST /api/device/events` | `deviceId`, `stream`, `first`, `events` | `acked`, with `wait: true` when another device holds the seat; or `restart: true` |

- `deviceId` is a UUID kept in `VRCXStorage`. It names the installation.
- `cursor` is the time the reader should re-read the log from. For a device the server has not seen it is 24 hours before now, upstream's own replay limit ([01](01-problems.md) G3). Lines another version of the client already stored are dropped by the tables' unique keys (`src/services/database/gameLog.js:114-221`).
- `lastN` is the last event number the server has processed for this stream, or 0.
- `restart: true` tells the reader the server does not know this stream (for example after a database restore). The reader then starts a new stream and replays from the cursor.
- A batch with no events is the keep-alive. The reader sends one every 15 seconds when idle.

Schemas: [appendix B](appendix-b-schemas.md).

## 3. Device reader (desktop)

One fork module is the only code that touches the native `LogWatcher` and the game-state calls. It has two entry points:

- `window.LogWatcher`, set in the Electron branch of `src/plugins/interopApi.js`, becomes the reader. Upstream reaches the replay (`Get`), `SetDateTill` and the notification rescan through it.
- `client-desktop/shims/update-loop.js`, which is fork code, calls the reader for live lines and game state in place of `LogWatcher` and `AppApi`.

What it does:

| Call | Reader behaviour |
|---|---|
| `SetDateTill(date)`, first call | Sends `hello` and starts LogWatcher one second before the returned cursor, in place of upstream's `date`. The extra second is needed because LogWatcher skips lines at or before the given time (`Dotnet/LogWatcher.cs:215`). |
| `Get()` | Returns LogWatcher's lines to upstream and copies them to the outbox with `replay: true`. |
| `GetLogLines()` | Returns the lines to upstream and copies them to the outbox. Drops a line it has already taken from `Get()`: LogWatcher delivers lines parsed during start-up through both calls (`LogWatcher.cs:287-309`). |
| `GetNotificationLog(since)` | Returns the lines to upstream and copies them to the outbox. |
| game state, each second | Passes the values to upstream as now. On a change, appends a `state` event with the device's time. |

**Order.** After a start the outbox holds events in this order: anything still stored from the previous run, then replayed lines, then one `state` event marked `initial` with the current state, then live lines and state changes as they happen. Live lines that arrive before upstream's start-up drain (ten seconds after mount, `src/coordinators/gameLogCoordinator.js:536-547`) wait behind it.

**Outbox.** Stored on disk, numbered, capped at 100,000 events or 50 MiB. An event is written to it before it is sent. It sends at once when idle, at most 500 events per request, one request at a time, and deletes what the server acknowledged. A failed request is retried with a back-off.

It is on disk because a game start or stop, with its exact time, and the crash-relaunch row (§6) cannot be read again from the log. The store is IndexedDB in the renderer, written with strict durability. If that proves unreliable in the Electron shell, the fallback is an append-only file written through the main process (spike SP6, [09](09-tests.md) §6).

**Replay from the cursor.** VRChat's log files are the durable copy. The reader re-reads them when:

- it starts (through upstream's own `SetDateTill` and `Get`);
- the outbox overflows, or the server answers `restart: true`. The reader discards the outbox, starts a new stream, calls `SetDateTill(cursor − 1 s)` and `Reset()` (`LogWatcher.cs:70-74`), drains `Get()` itself and forwards the lines with `replay: true`. It does not pass them to upstream, which processed them when they were live.

## 4. Server ingest

One module consumes each device's stream in order, one event at a time.

**Exactly once per stream.** The server stores the stream id and the last `n` it processed. Events at or below that number are dropped. A resend after a lost reply, or after a server restart, is therefore harmless.

**Replayed lines** are checked against the cursor: a line is dropped if it is earlier than the cursor's second, or in that second and already recorded there (see *Cursor* below). Live lines are never compared with a time, so a clock change on the device cannot drop them.

**Type classes.** A test reads the `case` labels out of `addGameLogEntry` and fails on a type with no class.

| Class | Types |
|---|---|
| processed | `location`, `location-destination`, `player-joined`, `player-left`, `portal-spawn`, `video-play`, `nowplaying`, `vrcx`, `resource-load-string`, `resource-load-image`, `event`, `notification`, `openvr-init`, `desktop-mode` |
| device only, dropped | `screenshot`, `api-request`, `sticker-spawn`, `vrc-quit`, `udon-exception`, `video-sync`, `avatar-change`, `photon-id` |

`openvr-init` and `desktop-mode` write no row but set a flag the server's game-stopped flow persists (`src/coordinators/gameCoordinator.js:39`), so the server needs them.

**Processing.** The server calls upstream's exported `addGameLogEntry(line, location)`.

- While a session is running, `location` is `locationStore.lastLocation.location`, as in upstream's live path (`gameLogCoordinator.js:505-519`).
- Otherwise it is the location tracked across the replayed lines, as in upstream's start-up replay (`:539-547`).
- Notification lines go to `notificationStore.handleGameLogNotification` (`src/stores/notification/index.js:275`). This is the fork's patch that makes the game log a second notification source, not upstream code.
- With the "game log disabled" setting on, upstream returns at once (`gameLogCoordinator.js:152`). The line is acknowledged and the cursor moves.

**Unknown players.** For a player not in its cache the flow fetches the user and their public profile (`gameLogCoordinator.js:239-245`). The desktop processes the line first, its request goes through the proxy, and REST observation puts the user in the server's cache ([05](05-commit-gate.md) §5.1). If the server reaches the line while that request is in flight, the two share it ([05](05-commit-gate.md) §5.3).

**Acknowledgement.** A line is acknowledged when every statement it caused has settled ([07](07-database-worker.md) §3). This is the guarantee that closes G1.

**Cursor.** After each line the server stores, in the device's row: the stream id, `n`, the line's second, and the hashes of the lines already processed in that second. One second can hold many lines, so the second alone is not enough: replaying a `location` line that was already processed would reset the player list (`gameLogCoordinator.js:187-197`).

**Write failure.** If a statement fails, ingest stops. The batch is not acknowledged, the device keeps its events, and the fault shows in health. The server then rebuilds the session from the database (§5.3) and takes the events again after a back-off. It does not retry the line on its own state: a second pass over `player-left` would find the player already removed and write nothing (`gameLogCoordinator.js:251-255`).

## 5. Session lifecycle

The server cannot see the game. It tracks a *session* per device from what the device reports, and stores whether one is open.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: device reports the game running
    Running --> Idle: device reports the game stopped
    Running --> Detached: device unreachable for 60 s
    Detached --> Running: device says hello, game running
    Detached --> Idle: device says hello, game stopped
    Detached --> Idle: a close rule fires
```

### 5.1 State changes

| Event | Server action |
|---|---|
| `state`, game running, session idle | `runLastLocationResetFlow(at)`, then upstream's `runUpdateIsGameRunningFlow(true, …)` (`src/coordinators/gameCoordinator.js:74`). Marks the session open. |
| `state`, game stopped, not `initial` | `runLastLocationResetFlow(at)`, then `runUpdateIsGameRunningFlow(false, …)`. The "left" rows carry the device's time. |
| `state`, game stopped, `initial` | The same, stamped with the time of the last line the server has for the session. The device was not watching when the game closed. |
| `state`, SteamVR changed | `runUpdateIsGameRunningFlow` with the new value. |

`runUpdateIsGameRunningFlow` calls the reset flow itself with no time (`gameCoordinator.js:60`). The server calls it first with the right time; by the second call the player list is empty and nothing is written (`src/services/database/gameLog.js:150`).

The server's `isGameRunning` and `lastLocation` are then real, which fixes three things at once:

- `runSetCurrentUserLocationFlow` takes its own early return (`src/coordinators/locationCoordinator.js:78-81`), so the second world-join writer is gone (G4).
- Auto Change Status passes its gate.
- Auto-accept uses the game-log location.

### 5.2 Hello

| Server's session for this device | Device reports | Server action |
|---|---|---|
| idle | game not running | Nothing. Replayed lines are processed as upstream processes its start-up replay. |
| idle | game running | Starts a session as in §5.1, then rebuilds from the database (§5.3). |
| running or detached | game running | Re-attaches. State is kept. |
| running or detached | game not running | Re-attaches and takes the replayed lines. The `initial` state event that follows them closes the session. |

### 5.3 Server restart

The stored flag makes a restart safe.

1. At boot, if a session is stored as open, the server sets upstream's game-running flag before it signs in. A pipeline `user-location` frame during start-up then cannot write an API-stamped world-join row.
2. When the friends list has loaded, upstream's own watcher rebuilds the instance and player list from the database (`src/stores/gameLog/index.js:165`, `tryLoadPlayerList` at `src/coordinators/gameLogCoordinator.js:45`).
3. The session is detached until the device says hello. Device requests are refused until the server is ready, so the rebuild has finished before any line is processed.
4. The device resends from the stored position.

Without step 2 the server would skip every `player-left` line for a player who joined before the restart (`gameLogCoordinator.js:251-255`).

`tryLoadPlayerList` is exported and is also what the server calls to rebuild after a write failure (§4).

### 5.4 Close rules for a detached session

A device can vanish without reporting that the game stopped: the PC loses power, or the desktop client is closed. The server then closes the session itself, stamped with its own time when the rule fires.

| Rule | Why |
|---|---|
| VRChat shows the account offline, and the device has been unreachable for 60 s | The game has ended. |
| The device has been unreachable for 30 minutes and VRChat shows the account in another instance | Covers an offline signal the server missed. |
| Another device reports its game running | The account is in use elsewhere. |

The account's API location is `userStore.currentUser.$locationTag`, kept current by the pipeline and the 5-minute poll.

While the account stays online in the same instance, the session stays open however long the device is away. If the device was only cut off, its lines arrive later and every row is exact. Closing early would let the API path write world joins that the replay then writes again.

### 5.5 More than one desktop

The expected setup has one desktop client ([02](02-model.md) §9). A second one is handled like this.

- **Seat.** One account plays one game at a time. The device whose session is open holds the seat.
- **Waiting.** While a session is open, the server does not process another device's events. It replies `wait: true` and acknowledges nothing; the device keeps the events on disk and asks again every 30 seconds. They cannot be processed during the session: a `location` line, even a replayed one, resets the live instance while a session is open (`src/coordinators/gameLogCoordinator.js:184-213`).
- **Hand-over.** When no session is open, waiting devices are served in the order they first asked. Their lines are processed as a replay. A device that reports its game running opens a session and takes the seat.
- **Two games at once.** A second device that reports its game running while the seat holder is attached waits like any other. *Not verified here:* VRChat is expected to end the older game when the account signs in elsewhere; the first device then reports its game stopped and the second takes over. If the seat holder is detached instead, the third rule in §5.4 closes its session at once.
- **Outputs** stay per device. A desktop whose game is not running raises alerts under "Game Closed", as it does today.

### 5.6 More than one server

The desktop client can hold several servers in its switcher and connects to one at a time.

- Each server in the switcher has its own outbox, stream id and cursor on the device.
- The reader writes into the outbox of the server currently selected. Switching servers leaves the other outbox on disk. It is sent when the desktop next connects to that server, within the outbox cap (§3).
- A server the desktop has not used before treats it as an unseen device and takes the last 24 hours of the log (§2). See §11 for what that means when two servers belong to different accounts.

## 6. A row only the device can compute

One upstream flow writes a game-log row from knowledge that is not in the log. When the crash-relaunch setting is on and VRChat did not close cleanly, the desktop relaunches the game and writes an `Event` row saying so (`src/coordinators/gameCoordinator.js:220-248`).

Relaunching is a device action, so the server skips that flow (§7). The row still has to be committed by the server. The desktop's database shim turns a call to `addGamelogEventToDatabase` into a synthetic `event` line on the device channel, in place of dropping it. The server commits it through the same path as a real line. For a real line the server has already processed, the insert is ignored by the table's unique key.

The manifest marks this one method "forward as a line". No other method needs it today.

## 7. Native calls on the server

The server no longer forwards native calls to a desktop. Its `AppApi`, `Discord`, `LogWatcher` and `AssetBundleManager` stand-ins return a fixed answer per method from a fork-owned table.

The answers matter where upstream branches on them. `VrcClosedGracefully` must answer `true`: otherwise the server would decide the game crashed, write a crash event and try to relaunch (`gameCoordinator.js:157-213`).

A test scans the modules the server loads for `AppApi.<name>` and the other three globals, and fails on a name the table does not list. A method upstream starts calling is then a decision at the next sync, not a silent `undefined`.

**The automatic VRChat settings backup** is the one flow found that works today only through forwarding. Upstream's loop calls `tryAutoBackupVrcRegistry` every hour (`src/stores/updateLoop.js:94-98`). On the server that loop is the one that runs, and the backup reads the registry and VRChat's `config.json` from the attached desktop (`src/stores/vrcx.js:657-705`), then stores the backup in the shared settings. With a fixed answer the server would take no backup. It would still move the shared last-backup date (`vrcx.js:773-789`), so the desktop would not take one either.

- The fork's existing early return in `tryAutoBackupVrcRegistry`, today `if (WEB)`, becomes `if (!LINUX && !WINDOWS)`. That covers the browser and the server, which set neither shell flag.
- The desktop's loop calls it every hour (§8). The backup is taken on the PC that has the registry and stored in the shared settings, as today.

## 8. Outputs

- The desktop's one-second loop gains `tryAutoBackupVrcRegistry()` every hour, as upstream's own loop has it (`src/stores/updateLoop.js:94-98`). See §7.
- It also gains `updateDiscord()` every three seconds, as upstream's own loop has it (`src/stores/updateLoop.js:107-112`). It reads the desktop's game-log location; the API location stays upstream's fallback when there is none (`src/stores/settings/discordPresence.js:133-147`). Discord presence needs the desktop client running, as it does today: the presence goes to the Discord app on the same PC.
- The server defines an inert `window.electron`, so the throw in [01](01-problems.md) §5 cannot happen. This ships in phase 0.
- `/api/agent`, `server/src/agent.js`, the forwarding in `server/src/globals.js` and the agent socket in `src-electron/main.js` are removed. The replay goes with them.

A later feature that needs the server to ask a desktop for something, such as launching VRChat on a PC from a phone, should be an explicit typed command with its own allow-list. It should not be a general method tunnel.

## 9. Current Instance snapshot and the activity clock

- **Snapshot.** `src/stores/currentInstance.js` (fork-added) builds the list of players in the current instance and keeps it after the game closes. Today a desktop publishes it through the settings key `VRCX_currentInstanceSnapshot`. The server has the same live state from phase 4, so the server's instance of the store becomes the only publisher. Clients keep applying it as they do now, from the `config` message. The desktop stops publishing.
- **Clock.** `server/src/shims/clock.js` bounds a still-open activity session by the last time a desktop agent was connected. It reads the device registry instead: now while the seat holder is attached, its last contact otherwise.

## 10. What happens when

| Event | Result |
|---|---|
| Server restarts during play | The device keeps its events and resends from the stored position. The server restores the session at boot (§5.3). No row is lost or written twice. |
| Network drops for a few minutes | The same, without the rebuild. |
| The outage outlasts the outbox | The reader discards the outbox and replays from the cursor out of the log files. Game start and stop times in the discarded part are lost; §5.4 closes the session. |
| The desktop client restarts or its renderer reloads | The stored outbox is sent first, in the same stream. Lines that upstream's start-up replay reads again are dropped by the cursor. |
| The game closes, then the desktop client is closed before the server is reachable | The stop event is in the stored outbox and is sent at the next start, with its exact time. |
| A second desktop connects while the first is in a game | Its events wait on its disk and are stored when the session ends (§5.5). |
| A desktop connects for the first time | It replays the last 24 hours of its log. Lines already stored are dropped by the tables' unique keys. |
| The desktop client is closed, the game keeps running | The session is detached and kept. When the client returns, lines since the cursor are replayed and every row is exact. |
| The desktop client is closed, then the game is closed | The session closes when VRChat shows the account offline. See §11. |
| The PC loses power in game | The same. |
| A database write fails on the server | Ingest stops and reports the fault. Nothing is acknowledged. It resumes after rebuilding the session. |
| The device clock is wrong | Rows carry the device's time, as they do today. |

## 11. Limits that remain

- **Leave times after an unwatched game exit.** If the game closes while the desktop client is not running, players present at the end get their "left" row at the time VRChat showed the account offline, not the time the game closed. Lines written in between are replayed later as upstream replays at start-up: joins and leaves that pair up are exact. Today those rows are usually lost.
- **Replay follows upstream.** Lines replayed while no session is open are processed the way upstream processes its own start-up replay, with its known looseness about players still present at the end of a replayed session.
- **Last session length after a restart.** The server does not run the game-started flow when it restores a session at boot, so the "last session" figure for that session is measured from the restart.
- **One game per device.** Lines from two VRChat processes on one PC are assumed not to interleave.
- **A new desktop's older play.** A desktop the server has never seen replays its last 24 hours (§2). Play on it before that is not recovered.
- **Servers for different accounts.** VRChat's log does not say which account played. If a desktop's switcher holds servers for two accounts, the first 24-hour replay to the second server can include play from the first account (§5.6).

## 12. What is deleted

- `server/src/agent.js`, the agent-aware half of `server/src/globals.js`, and `/api/agent`.
- The agent socket and its reconnect in `src-electron/main.js`, and the matching preload entries.
- The desktop's role as publisher of the Current Instance snapshot.
