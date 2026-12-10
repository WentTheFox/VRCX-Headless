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

**Headless mode only.** Everything here applies to a desktop client in headless mode. In local mode, the default for a new install (`src-electron/desktopMode.js`), the desktop is upstream's app: it owns its database, runs upstream's own loop and takes its own backups, and the device reader is not installed. The reader is chosen at the same point as today's headless shims (`client-desktop/shims/update-loop-dispatch.ts`, `install-globals.ts`).

**The move to a server.** When a local install moves to headless mode, its database replaces the server's (`server/src/db-import.ts`), and the fork-owned `device` table goes with it. The server then does not know the device's stream and answers `restart: true` (§2.2); the reader starts a new stream and replays from the cursor. A device unknown to the imported database gets the cursor for an unseen device (§2.1), and the rows it already wrote in local mode are dropped by the tables' unique keys. If its game is running at that moment, the session opens only after the replay and its player list is rebuilt from those rows (§5.2), so no extra "left" rows and no negative times are written (S31, [09](09-tests.md) §2).

**Tasks.** The device table, registry, session, cursor and seat are task 4.1, which also adds the device section to the `/api/health` that task 2.8 creates (the server has no health endpoint today); server ingest is 4.2; the reader and outbox are 4.4; the desktop loop's backup and Discord presence are 4.5. They ship in release A, where server ingest runs as a dry run that computes rows and does not store them (§4.1, [09](09-tests.md) §5); 4.6 makes the server the committer in release B ([10](10-delivery-plan.md) §2). The harness pieces the tests below need (scripted device, reader unit tests against a fake LogWatcher, a .NET test that feeds a recorded log through the real LogWatcher) are 0.11c. Spike SP4, run offline against recorded logs, is 0.13. Spikes SP6 (the outbox store) and SP8 (the position cursor) are 0.16, in phase 0 beside it, on 0.11c's .NET LogWatcher test, so the cursor's shape and the outbox's store are fixed before 4.1 builds the device table.

## 1. Events

A device sends one ordered stream. Each event has a number `n` that rises by one within a stream.

| Kind               | Content                                                                      | Source                                                            |
| ------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `log`              | one parsed line `[file, dt, type, ...args]`, and a `replay` flag             | `LogWatcher.GetLogLines()` (live) and `LogWatcher.Get()` (replay) |
| `notification-log` | one parsed notification line                                                 | `LogWatcher.GetNotificationLog()` (fork-added)                    |
| `state`            | `gameRunning`, `steamVRRunning`, the device time `at`, and an `initial` flag | the one-second loop                                               |

Every `log` event keeps its `file`, the name of the VRChat log file the line came from. VRChat writes one file per launch, so the server reads a change of file inside a replay as a game exit (§5.7). Upstream's own service drops the name when it parses a line (`src/services/gameLog.js:104-118`); the reader takes the raw array before that.

A _stream_ is one outbox. It has a random id and its own numbering, and it survives a restart of the desktop client. A new stream starts only when the outbox is discarded (§3).

## 2. Endpoints

| Request                         | Body                                                                                        | Reply                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `POST /api/device/hello`        | `deviceId`, `name`, `platform`, `stream`, `gameRunning`, `steamVRRunning`                   | `seat`, `cursor`, `lastN`, `nextN`                                                |
| `POST /api/device/events`       | `deviceId`, `stream`, `first`, `events`, and the current `gameRunning` and `steamVRRunning` | `acked`, with `wait: true` when another device holds the seat; or `restart: true` |
| `POST /api/device/release-seat` | `deviceId`                                                                                  | `released`, false when that device held no seat (§5.4)                            |
| `POST /api/device/forget`       | `deviceId`                                                                                  | `forgotten`, false for an unknown device (§5.5)                                   |

- `deviceId` is a UUID kept in `VRCXStorage`. It names the installation.
- `cursor` is the time the reader should re-read the log from (§2.1).
- `lastN` is the last event number the server has processed for this stream, or 0.
- `nextN` is the lowest number the reader may give its next new event. It is at least `lastN + 1`. The reader numbers from the higher of `nextN` and its own outbox's highest number plus one (§2.2).
- `restart: true` tells the reader the server does not know this stream, or that the batch leaves a gap after what it has processed (§2.2). An overlap is not a restart.
- A batch with no events is the keep-alive. The reader sends one every 15 seconds when idle, and only when its outbox is empty, so a keep-alive also tells the server the device has caught up (§5.2).
- Every batch carries the device's current game state, so the server learns it even from a batch it refuses (§5.4, §5.5).
- **Desktop sessions only.** All four routes (`hello`, `events`, `release-seat` and `forget`) accept only a session presented as `Authorization: Bearer`, which is how the desktop signs in. They read only that header, not `readSessionToken`, which falls back to the cookie (`server/src/http-auth.ts:242-248`). A request presented with the session cookie, which is how a browser signs in, is refused with 403 before its body is read, so a web client cannot register a device, take or release the seat, forget a device or inject game-log lines. A browser can still see the devices and the seat in `/api/health`. `/api/session/refresh` reads only the header too, so a browser cannot turn its cookie into a bearer token; that rule closes a live exposure and lands earlier, in task 0.4 ([13](13-access-control.md) §4.8). Task 0.4's Origin and content-type rule therefore never applies to the device routes: they have no cookie path. A test sends each of the four with a valid cookie session and expects 403, and with a bearer token for the same session and expects it to be accepted. The rule is [13](13-access-control.md) §4.8.
- **Readiness.** Until `serve` has restored the stores (and, from release B, finished the rebuild of §5.3), every device route answers 503 with `Retry-After`, and the reader retries as for any failed request.

Schemas: [appendix B](appendix-b-schemas.md).

### 2.1 Cursor for an unseen device

For a device the server has not seen, the cursor is the later of two times: 24 hours before now, upstream's own replay limit ([01](01-problems.md) G3), and the newest stored game-log row that a device's log wrote. The newest row is found almost as upstream finds it. Upstream takes, from each of `gamelog_location`, `gamelog_join_leave`, `gamelog_portal_spawn`, `gamelog_event`, `gamelog_video_play` and `gamelog_resource_load`, the `created_at` of the row with the highest `id` (`ORDER BY id DESC LIMIT 1`, not by time), then the latest of those six (`getLastDateGameLogDatabase`, `src/services/database/gameLog.js:1134-1164`). The server's fork query does the same, ordered by `id` as upstream is, but skips every row the server stamped with its own clock: the ids recorded in `device_api_location` (§5.8), which holds both the API path's world joins and the rows of a session the server closed at its own time (§5.4).

Without that exclusion the first connect with the game already running would lose the opening of the visit. The API path writes a world-join row stamped with the server's time T0+δ while no session is open (`src/coordinators/locationCoordinator.js:90-118`); as the newest row it would set the cursor to T0+δ, and the log's `location` line at T0 and the burst of `player-joined` lines after it would be dropped as older than the cursor (§4, `Dotnet/LogWatcher.cs:215`). The visit's log-stamped row would never be written, so §5.8 would have nothing to replace, and the players there at the join would never get "left" rows. The same holds whenever an API row from play elsewhere, such as on Quest, is newer than PC play not yet replayed.

This differs from upstream in one case. Upstream uses the newest row only if it lies within the last 24 hours; otherwise it uses now, so a desktop whose newest row is more than a day old replays nothing at start-up (`gameLog.js:1159-1161`). The server replays the last 24 hours in that case.

Lines another version of the client already stored are dropped by the tables' unique keys (`src/services/database/index.js:168-201`, inserted with `INSERT OR IGNORE` at `gameLog.js:112-231`). Scenario S24 ([09](09-tests.md) §2) covers this rule.

### 2.2 Stream numbering and re-announcing state

- **Numbering.** The reader numbers a new event from the higher of two values: the `nextN` its last `hello` returned, and the highest number in its outbox plus one. The outbox normally decides. Take a server that has processed up to 100 while the outbox holds 101 to 300, unsent because the server was down: `hello` returns `nextN = 101`, because the server has never seen 101 to 300, and numbering new events from it would give two events the number 101. `nextN` decides only when the outbox was lost but the stream id kept, so the reader cannot reuse a number the server has already taken.
- **Batches follow on.** Before sending a batch, the reader drops outbox events at or below the `lastN` it last learned, so a batch starts at `lastN + 1`. The server answers:
  - `first = lastN + 1`: processes the batch.
  - `first ≤ lastN`, an overlap: skips the events at or below `lastN`, processes the rest and acknowledges as usual. An overlap is what a retry looks like when its first attempt was still being processed, or when its reply was lost; it is not lost state.
  - `first > lastN + 1`, a gap: `restart: true`. A gap means the server lost state (a restore, an import) or the reader has a fault, and is handled by starting again from the log.
- **One request at a time per stream.** The server serialises each stream. A batch or `hello` that arrives while an earlier request for the same stream is being processed waits for it, and then answers from the `lastN` that request left. Without this a retry sent after a timeout, while the first attempt was still working through its 500 events (a line can wait on the network, and a storage failure is retried up to five times with a back-off, §4), would either run the same events twice or meet a `lastN` that moved under it.
- **After `restart`.** The reader starts a new stream, carries its non-replayable events into it (§3, _Starting a new stream_), discards the rest of its outbox, sends `hello` to get the server's current cursor, and only then replays from it. This is one of the rules that make a rollback and forward between releases safe ([10](10-delivery-plan.md) §5). Scenario S28 checks it once, as a release-candidate check against tagged 4A and 4B builds ([09](09-tests.md) §2).
- **Hello again.** The reader sends `hello` on every reconnect, before retrying a failed request, on every new stream (after an overflow or a `restart`), whenever the server answers `restart`, and when its game state changes while it is told to wait (§5.5). Each `hello` carries the current game state.
- **`initial` after every hello.** After every successful `hello` the reader appends a `state` event marked `initial` with the current game state. When the `hello` starts a replay (at start-up, or on a new stream), the `initial` event goes after the replayed lines (§3, _Order_). This is how a session closed by a rule reopens when the device comes back with the game still running (§5.2, S32): a reconnect is not a start, and the game state has not changed, so without it no `state` event would follow.
- **Any event moves Detached to Running.** An event from the device holding the seat re-attaches its session, whether it comes in a `hello` or a batch (§5).

## 3. Device reader (desktop)

One fork module is the only code that touches the native `LogWatcher` and the game-state calls. It has two entry points:

- `window.LogWatcher`, set in the Electron branch of `src/plugins/interopApi.js`, becomes the reader. The fork's hook there, `installDesktopGlobals()` (`interopApi.js:50-51`, running `client-desktop/shims/install-globals.ts`), is where it is installed, so no new patch is needed. Upstream reaches the replay (`Get`), `SetDateTill` and the notification rescan through it.
- `client-desktop/shims/update-loop.ts`, which is fork code and runs only in headless mode, calls the reader for live lines and game state in place of `LogWatcher` and `AppApi`.

What it does:

| Call                            | Reader behaviour                                                                                                                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SetDateTill(date)`, first call | Sends `hello` and starts LogWatcher one second before the returned cursor, in place of upstream's `date`. The extra second is needed because LogWatcher skips lines at or before the given time (`Dotnet/LogWatcher.cs:215`).                                          |
| `Get()`                         | Returns LogWatcher's lines to upstream and copies them to the outbox with `replay: true`, except lines at or before the last line it has already forwarded.                                                                                                            |
| `GetLogLines()`                 | Returns the lines to upstream and copies them to the outbox. Drops a line it has already taken from `Get()`: every line LogWatcher parses after its first pass goes both to the queue `GetLogLines()` drains and to the list `Get()` drains (`LogWatcher.cs:287-309`). |
| `GetNotificationLog(since)`     | Returns the lines to upstream and copies them to the outbox.                                                                                                                                                                                                           |
| game state, each second         | Passes the values to upstream as now. On a change, appends a `state` event with the device's time.                                                                                                                                                                     |

**Order.** After a start the outbox holds events in this order: anything still stored from the previous run, then replayed lines, then one `state` event marked `initial` with the current state, then live lines and state changes as they happen. Live lines that arrive before upstream's start-up drain (ten seconds after mount, `src/coordinators/gameLogCoordinator.js:534-547`) wait behind it. Every later successful `hello` appends another `initial` event (§2.2).

**Independent of the server and of sign-in.** The reader runs from start-up whether or not the server can be reached and whether or not upstream is signed in.

- Today the desktop loop reads live lines only while `watchState.isLoggedIn` (`client-desktop/shims/update-loop.ts:48-51`). The reader drains LogWatcher on every tick into the outbox, and hands lines to upstream only while it is signed in, so upstream sees what it sees today.
- `state` events are captured from start-up, before sign-in.
- If the server cannot be reached at start-up, upstream's `getGameLogTable` cannot read its start date (`gameLogCoordinator.js:524-526`), because the database is on the server, and LogWatcher would never start: only `SetDateTill` sets its thread running (`LogWatcher.cs:76-81`). The reader therefore keeps its own cursor on the device, the time of the last `log` event it stored, and starts LogWatcher from it when `hello` cannot be reached.
- When `hello` succeeds later, the two cursors are reconciled. Whenever the outbox holds unsent lines, the server's cursor is earlier than the reader's, because the reader's cursor is what it stored, not what was acknowledged; that alone is not a gap. A gap exists only when the server's cursor is earlier than the oldest `log` event in the outbox (or, with no `log` event in it, earlier than the point the reader started LogWatcher from). Then the reader reads the gap from the log, from the server's cursor up to that oldest event (`SetDateTill` and `Reset()` as in _Replay from the cursor_ below, keeping only the lines before that event), and puts those lines ahead of its unsent events: nothing above the `lastN` that `hello` returned has been processed, so the unsent events can be renumbered after the gap's lines. Nothing in the outbox is discarded, and above all not its non-replayable events (below). Lines the server already has are dropped by the server's cursor (§4).
- So the case §10 promises to handle holds even when the server is still down at the next start: the game closes, the desktop client is closed before the server is reachable, and the stored stop event is sent, with its exact time, once the server answers.

**Outbox.** Stored on disk, numbered, capped at 100,000 events or 50 MiB. An event is written to it before it is sent. It sends at once when idle, at most 500 events per request, one request at a time, and deletes what the server acknowledged. A failed request is retried with a back-off, after a new `hello` (§2.2). The server accepts up to 1,000 events in a batch ([appendix B](appendix-b-schemas.md) §2, `DeviceBatch`): the reader's cap is lower on purpose, so a reader built with a different cap still fits.

- Device-only types (§4) are filtered out before the outbox. They never take space in it or on the wire.
- A replayed line at or before the reader's last forwarded line is dropped before the outbox. `Get()` returns every line LogWatcher has added to its list since the last `Get()`; the list is cleared only by `Get()` and `Reset()` (`LogWatcher.cs:105-119`, `:1467-1500`), and live lines go into it too (`:303`). A renderer reload therefore gets back, as a "replay", every line since the last drain, all of them already forwarded live.
- After an overflow while the server is unreachable, the reader discards the outbox's replayable events, and then stores only non-replayable events until the server can be reached. It then starts a new stream as below.

It is on disk because a game start or stop, with its exact time, and the crash-relaunch row (§6) cannot be read again from the log. These are the _non-replayable_ events: `state` events, and the synthetic crash-relaunch `event` line. Nothing discards them except the rule for kept state events below. The store is append-only files written through the main process, under VRCX's own data folder (`getVRCXPath()`: `%APPDATA%\VRCX` on Windows, `~/.config/VRCX` on Linux), one folder per server, on both systems ([decision 0012](../../decisions/0012-desktop-outbox-storage.md)). They are numbered segment files, one event per line, each line with a checksum. A non-replayable event is fsynced before it counts as stored (if the write succeeds but the fsync fails, it counts as stored anyway rather than be written twice: [known limitations](../../known-limitations.md)); replayable lines are fsynced in batches, about every 500 ms. A segment is deleted whole once every event in it is acknowledged, never rewritten; on open, a torn or bad-checksum last line is dropped. On overflow, only replayable events are dropped.

**Starting a new stream.** After an overflow or a `restart`, the reader keeps its non-replayable events, discards the rest, starts a new stream, sends `hello` and replays the log from the server's cursor. The new stream holds, in this order:

1. the replayed lines, from the server's cursor to the newest line in the log;
2. the kept `state` events whose times are after the newest replayed line, and every kept crash-relaunch line. A kept `state` event whose time falls inside the replay span is dropped: processed after the replay, a stop at T9 would write "left" rows stamped T9 for players the replay had already seen leave at T10, and `gamelog_join_leave`'s unique key (`created_at`, `type`, `display_name`, `src/services/database/index.js:177`) would keep both. Inside the span the replay itself closes past sessions at file changes and `vrc-quit` lines (§5.7), so only the exact start and stop times of those events are lost. A crash-relaunch line is one insert whose duplicate the unique key ignores, so its place does not matter;
3. one `initial` event with the current state.

**Replay from the cursor.** VRChat's log files are the durable copy. The reader re-reads them when:

- it starts (through upstream's own `SetDateTill` and `Get`);
- the outbox overflows, or the server answers `restart: true`. The reader starts a new stream as above, sends `hello`, calls `SetDateTill(cursor − 1 s)` and `Reset()` (`LogWatcher.cs:70-74`), drains `Get()` itself and forwards the lines with `replay: true`. It does not pass to upstream the lines upstream already processed live;
- `hello` succeeds after a start with the server unreachable, and the server's cursor shows a gap. The reader reads only the gap, as described above.

**`Reset()` and `Get()` race.** `Reset()` only sets a flag and interrupts the watcher thread (`LogWatcher.cs:70-74`). `Get()` runs a full `Update()` on the caller's thread (`:1467-1469`) while the watcher thread may be in its own `Update()` (`:83-97`). Both touch `m_LogContextMap`, a plain `Dictionary` (`:25`), and nothing in `ThreadLoop` catches an exception from `Update()`. Two passes at once can corrupt the map or end the thread.

- After `Reset()` the reader waits for the watcher thread's pass before its first `Get()`. The interrupt wakes the thread at once, so the wait is two loop periods (two seconds).
- The wait is a timing assumption. If the .NET test (task 0.11c) shows the race, the fix is a small .NET patch that holds a lock around `Update()`, listed in [10](10-delivery-plan.md) §6.1. The SP8 patch, if adopted, includes it; if SP8 is not adopted and the test shows the race, the lock is a patch of its own, built in phase 4 before the reader relies on `Reset()`.
- During the first pass after `Reset()`, new lines go only into the list, not into the live queue (`LogWatcher.cs:292`). Replayed lines newer than the last live line the reader delivered are therefore passed to upstream as well as forwarded, or upstream would never see them.

## 4. Server ingest

One module consumes each device's stream in order, one event at a time.

**Exactly once per stream.** The server stores the stream id and the last `n` it processed, and handles one request per stream at a time (§2.2). The reader learns `lastN` from `hello` before every retry, so a resend after a lost reply, or after a server restart, normally carries only events the server has not processed. When it does not, for example because the retry's `hello` reached the server before the first attempt did, the retry waits for that attempt and the events at or below the new `lastN` are skipped. Events at or below `lastN` are never processed, and only a gap is answered with `restart`.

**Replayed lines** are checked against the cursor: a line is dropped if it is earlier than the cursor's second, or in that second and already recorded there (see _Cursor_ below). Live lines are never compared with a time, so a clock change on the device cannot drop them.

**Type classes.** A test reads the `case` labels out of `addGameLogEntry` and fails on a type with no class.

| Class                | Types                                                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| processed            | `location`, `location-destination`, `player-joined`, `player-left`, `portal-spawn`, `video-play`, `nowplaying`, `vrcx`, `resource-load-string`, `resource-load-image`, `event`, `notification`, `openvr-init`, `desktop-mode` |
| device only, dropped | `screenshot`, `api-request`, `sticker-spawn`, `vrc-quit`, `udon-exception`, `video-sync`, `avatar-change`, `photon-id`                                                                                                        |

The reader filters device-only types out before the outbox (§3), except `vrc-quit`, which it forwards because it ends a past session in a replay (§5.7). The server still drops any device-only type it receives; `vrc-quit` is read by ingest and not passed to `addGameLogEntry`.

`openvr-init` and `desktop-mode` write no row but set a flag the server's game-stopped flow persists (`src/coordinators/gameCoordinator.js:40`), so the server needs them.

**Processing.** The server parses each line with `gameLogService.parseRawGameLog` and calls upstream's exported `addGameLogEntry(line, location)` itself, on the device ingest's own serial queue. It does not use upstream's live path, `addGameLogEvent`, whose private queue swallows a failure, so its promise cannot tell a stored line from a failed one ([08](08-structure-and-tooling.md) §3). The location argument follows a copy of upstream's rule, kept in `server/src/ingest/` with a drift test on the two private functions it copies (`processGameLogEvent` and `updateGameLog`, `gameLogCoordinator.js:505-519`, `:534-548`):

- While a session is running, `location` is `locationStore.lastLocation.location`, as in upstream's live path (`gameLogCoordinator.js:505-519`).
- Otherwise it is the location held in the device's replay context (§5.7), as in upstream's start-up replay (`:539-547`), and the line is processed as §5.7 describes. This applies to every line processed with no session open, including live lines stored while the device was cut off.
- Notification lines go to `notificationStore.handleGameLogNotification` (`src/stores/notification/gameLogNotifications.js:44`, wired into the store at `index.js:261-262`). This is the fork's overlay module and patch that make the game log a second notification source, not upstream code.
- With the "game log disabled" setting on, upstream returns at once (`gameLogCoordinator.js:152`). The line is acknowledged and the cursor moves.

**Unknown players.** For a player not in its cache the flow fetches the user and their public profile (`gameLogCoordinator.js:239-245`). The desktop processes the line first, its request goes through the proxy, and REST observation puts the user in the server's cache ([05](05-commit-gate.md) §5.1). If the server reaches the line while that request is in flight, the two share it ([05](05-commit-gate.md) §5.3).

- For a line with `replay: true` the server makes no such fetch. Ingest runs each line in its own context, and the server's request layer answers a user or profile fetch made from a replayed line with a local "skipped" failure, without a request to VRChat. A test checks that the skipped call raises no unhandled rejection.
- A fetch caused by a live line is behind a per-minute budget, and a user VRChat reported missing is kept in a known-missing cache, so a busy instance or a malformed line cannot cause a burst of requests (risk R12, [10](10-delivery-plan.md) §7). Proposed values: 30 lookups a minute, and 24 hours in the known-missing cache. Both are environment variables (§13), and the dry run's lookup counts confirm them (§4.1).

**Acknowledgement.** A line is acknowledged when every statement it caused has settled ([07](07-database-worker.md) §3). This is the guarantee that closes G1.

**Cursor.** After each `log` event the server stores, in the device's row: the stream id, `n`, the cursor second, and the hashes of the lines already processed in that second.

- Only `log` events advance the cursor. `state` and `notification-log` events move `n`, not the cursor.
- The cursor second is the newest `dt` processed. A line older than it, which a device clock change can produce, does not move it back.
- One second can hold many lines, so the second alone is not enough: replaying a `location` line that was already processed would reset the player list (`gameLogCoordinator.js:187-197`). The hashes are a multiset: each hash has a count, so two identical lines in one second are each processed once.
- The row also holds the device's replay context (§5.7), so a replay that resumes after a restart starts from the same state, and the `nextN` that `hello` returns (§2.2).

The `device` table and the two other fork tables this document adds, `device_dead_letter` (§4, _Write failure_) and `device_api_location` (§2.1, §5.8), are listed in [07](07-database-worker.md) §7. They are expected schema differences for AGENTS.md §6.3 ([10](10-delivery-plan.md)).

The cursor matches a replayed line to the original by its content. This has known limits (§11): LogWatcher's parse context (`RecentWorldName`, `VideoPlaybackErrors`, `LogWatcher.cs:1523-1533`) is rebuilt after `Reset()` or a restart, so a replayed line can parse differently from the original; and the hour that repeats when daylight saving time ends repeats timestamps (`LogWatcher.cs:334-347` converts local time). Spike SP8 ([09](09-tests.md) §6, task 0.16 in phase 0, so the cursor's shape is settled before task 4.1 builds the `device` table) tests the alternative: a per-file position cursor, the byte offset of each line in its log file. LogWatcher's own `logContext.Position` (`LogWatcher.cs:177`, `:184`) is not that offset: it is the position of the `FileStream` under a buffered `StreamReader`, stored only when `ReadLine()` returns null at the end of the file, so it marks where the next pass starts, not where a line is. The .NET patch therefore counts the bytes of each line itself as it reads (the line's UTF-8 length plus its line ending) and sends the offset after the line with it. The patch is listed in [10](10-delivery-plan.md) §6.1, and the cursor is adopted if SP8 shows it is small and that the counted offset matches the file. If it is not adopted, the timestamp-and-hash cursor stays, with the limits in §11.

**A line whose processing throws.** Upstream code can throw on content from the log, which another player can influence: for example `decodeURI` on a malformed video URL (`gameLogCoordinator.js:281`). Such a line is logged with its file and time, counted in health, stored in the fork table `device_dead_letter` with kind `threw`, and acknowledged, and the cursor moves past it. Before the next line the server recovers its state by the same rule as for a write failure (below): with a session open, it rebuilds the session from the database (§5.3); with no session open, it restores the replay context stored with the cursor. The database is the wrong source during an idle replay: its newest location row can be a newer API or Quest row, and the following replayed rows would get the wrong `location`. The line is not retried: it would throw the same way. The rules are in [03](03-guarantees.md) §4.1 (S33).

**Write failure.** A statement that fails is a storage failure ([03](03-guarantees.md) §4.1). While the line is retried, nothing from it on is acknowledged, the device keeps its events, and the fault shows in health.

- Before each attempt the server rebuilds its state. With a session open, it rebuilds the session from the database (§5.3). With no session open, it restarts the replay at the failed line from the replay context stored with the cursor (§5.7).
- It does not retry the line on its own state: a second pass over `player-left` would find the player already removed and write nothing (`gameLogCoordinator.js:251-255`).
- The line is retried up to 5 times, with a back-off from 1 s to 30 s. If every attempt fails, it is stored in `device_dead_letter` with kind `storage` and the last error, acknowledged, and ingest moves on.
- Ingest stops only if the dead-letter insert fails too. Then nothing is acknowledged and health shows it.

### 4.1 Dry run in release A

In release A ingest runs every rule above but stores no game-log row; the desktop still writes its own ([09](09-tests.md) §5, [10](10-delivery-plan.md) §2). Lines are acknowledged and the cursor moves as in release B, so the stream, the cursor and the failure rules are exercised for real.

- **Sessions.** `state` events are recorded in the device registry, which tracks Idle, Running and Detached and the seat as §5 describes. They do not set the server's `isGameRunning`, so every line, live or replayed, is processed as an idle replay in the device's replay context (§5.7). The seeding decision of §5.1.1 is computed and logged, not applied. A live `state` event reporting the game stopped closes the replay context's play, stamped with its `at`, as the end of a replay does (§5.7), so the "left" rows the desktop writes at game exit are compared too. The in-session path (the live branches of `addGameLogEntry`, seeding at session open, the rebuild of §5.3) therefore first runs in release B. _Open question:_ whether to play an in-session dry run before the switch, with sessions driving `isGameRunning` while ingest still stores nothing. Recommended: yes, at least three sessions on that build before 4.6 merges.
- **Capture.** In an ingest context marked dry run, the commit gate ([05](05-commit-gate.md) §3.1) intercepts the writers a log line can reach (the row "`event` from phase 4, `user` before" of [appendix A](appendix-a-database-methods.md) §1) and returns what upstream's write returns, with no statement sent. As a backstop, the gateway ([07](07-database-worker.md) §3) refuses and logs every other write statement issued in a dry-run ingest scope. That covers the config writes device lines cause: `isGameNoVR` from `openvr-init` and `desktop-mode` (`src/coordinators/gameLogCoordinator.js:415`, `:420`) and `VRCX_hideYoutubeBotErrorPrompt` from the YouTube bot-error prompt (`:469`). The desktop writes those itself in release A. The server's in-memory store values still change, which affects nothing it stores.
- **Notifications.** `notification-log` events and `notification` lines move `n` and are not processed: the desktop writes them, as today.
- **Compare.** The gate also observes the desktop's RPC calls of the same writers. Both sides are keyed by the table's unique key (`src/services/database/index.js:168-201`) and held for a settle window (proposed 2 minutes, or until the play closes). A key found on one side only, or with different columns, is logged at `warn` as an `ingest dry-run difference` with the line, its file, `n` and both rows. "Left" rows at the close of a past session that the desktop did not write are counted as explained (§5.7). Counters (matched, server only, desktop only, differing, explained) are in the device section of `/api/health`.
- **Across a restart.** The counters are in memory and start again at zero after a restart. The `warn` lines are the record, and the checklist's mid-session restart is read from them. Comparisons still inside their settle window at shutdown are logged as unsettled, with their keys, and not counted as differences. After the restart the device resends from `lastN + 1`, so lines processed before it are not computed again. _Open question:_ whether to store differences in a fork table as well, so they survive the restart without reading logs. Recommended: no; it would add a table that 4.6 must then drop.

## 5. Session lifecycle

The server cannot see the game. It tracks a _session_ per device from what the device reports, and stores whether one is open.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: initial state event, game running
    Idle --> Running: state event, game started
    Idle --> Running: caught up, game running (backstop)
    Running --> Idle: device reports the game stopped
    Running --> Detached: device unreachable for 60 s
    Detached --> Running: any event from the device, game running
    Detached --> Idle: device reports the game stopped
    Detached --> Idle: a close rule fires
```

A session opens on a `state` event: an `initial` one, which the reader sends after the start-up replay and after every later successful `hello` (§2.2), or a change. A `hello` that reports the game running does not open one by itself: the lines before the `initial` event are processed with the server's `isGameRunning` false (§5.7). As a backstop for a reader that did not send the `initial` event, an idle session also opens from a `hello` or batch that reports `gameRunning: true` once the device has caught up, if the seat is free. The server knows the device has caught up when it receives a keep-alive (an empty batch, sent only with an empty outbox, §2); a `hello` reporting the game running is acted on at the next keep-alive. That open is stamped with the server's time, since neither carries an `at`.

### 5.1 State changes

| Event                                | Server action                                                                                                                                                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`, game running, session idle  | Clears `lastLocation` without writing (§5.7), then `runLastLocationResetFlow(at)` and upstream's `runUpdateIsGameRunningFlow(true, …)` (`src/coordinators/gameCoordinator.js:75`). Marks the session open. Seeds the instance only from the play now running (§5.1.1). |
| `state`, game running, session open  | Nothing. This is the `initial` event after a reconnect's `hello` (§2.2).                                                                                                                                                                                               |
| `state`, game stopped, not `initial` | `runLastLocationResetFlow(at)`, then `runUpdateIsGameRunningFlow(false, …)`. The "left" rows carry the device's time.                                                                                                                                                  |
| `state`, game stopped, `initial`     | The same, stamped with the time of the last line the server has for the session. The device was not watching when the game closed.                                                                                                                                     |
| `state`, SteamVR changed             | `runUpdateIsGameRunningFlow` with the new value.                                                                                                                                                                                                                       |

`runUpdateIsGameRunningFlow` calls the reset flow itself with no time (`gameCoordinator.js:61`). The server calls it first with the right time; by the second call the player list is empty and nothing is written (`src/services/database/gameLog.js:149-155`).

The server's `isGameRunning` and `lastLocation` are then real, which fixes three things at once:

- `runSetCurrentUserLocationFlow` takes its own early return (`src/coordinators/locationCoordinator.js:78-81`), so the second world-join writer is gone (G4).
- Auto Change Status passes its gate.
- Auto-accept uses the game-log location.

**Event time.** The game-running flow reads the clock itself. Where the server can set the device's time `at` without a patch it does; the rest are limits (§11).

| Value                                                      | Where upstream takes the time                                                                                                              | Server action                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$online_for`, `$previousAvatarSwapTime` at start          | `markCurrentUserGameStarted` sets both to `Date.now()` (`src/stores/user.js:908-912`)                                                      | Sets both to `at` after the flow returns. Setting them before the call would be overwritten.                                                                                                                                    |
| last session length, `VRCX_lastGameSessionMs`/`…OfflineAt` | `runGameRunningChangedFlow` measures to `Date.now()` (`gameCoordinator.js:41-52`)                                                          | Reads `$online_for` before the call; afterwards calls `gameStore.setLastSession(at − start, at)` and writes both keys again with those values.                                                                                  |
| `$offline_for` at stop                                     | `markCurrentUserGameStopped` (`user.js:914-918`)                                                                                           | Set to `at` after the flow returns.                                                                                                                                                                                             |
| avatar wear time at stop                                   | `addAvatarWearTime` (`gameCoordinator.js:58`)                                                                                              | Nothing to do. Upstream calls it after `markCurrentUserGameStopped` has cleared `$previousAvatarSwapTime` (`:53`), so it returns at once (`src/coordinators/avatarCoordinator.js:628-636`) on the desktop and the server alike. |
| Current Instance `leftTime`, `updatedAt`                   | `Date.now()` in the fork's own store (`overlay/src/stores/currentInstance.js`, `syncLeavers` and `buildLive`, and the game-closed watcher) | The store takes the time from an injected clock that ingest sets to the `dt` of the line being processed, or to `at` for a state event. It is a fork file, so no patch is needed.                                               |
| now-playing ticker                                         | elapsed time from the wall clock (`src/stores/gameLog/index.js:343-344`); the start comes from the line (`:279-296`)                       | Left as is. No row depends on it; the server's copy is display state only. A limit (§11).                                                                                                                                       |

#### 5.1.1 Seeding the instance at session open

Opening a session must not load the instance of an earlier play. If it did, the first live `location` line would run `runLastLocationResetFlow(dt)` against it: an `OnPlayerLeft` row for every player re-added from the old visit, with `time = now − joinTime`, which is days, and an `UPDATE gamelog_location SET time = …` on the old row, which overwrites the old visit's stored duration (`src/coordinators/locationCoordinator.js:144-166`, `src/services/database/gameLog.js:127-131`). Upstream never loads the player list on a game start; it does so only when the friends list loads while the game is running (`gameLogCoordinator.js:53`), within its one-day, 500-row window.

So at session open the server sets `lastLocation` and the player list only from the play now running, in this order:

1. **The replay context** (§5.7), when its location came from the current log file: the file of the newest `log` event the device has delivered, with no `vrc-quit` line after the location. That is the case after a first connect with the game running (S31), and after a reconnect that follows a close by rule 1 (S32): the lines just processed are the current play's. The context's location and player list are copied in; no database query is made.
2. **The database**, for a non-`initial` start only, when the newest location row that a device's log wrote (the query of §2.1, which skips server-stamped rows) has `created_at` at or after the start's `at`. Only then is the §5.3 rebuild run.
3. **Otherwise nothing.** `lastLocation` stays empty, as upstream's does on a game start, and the first live `location` line sets it.

An `initial` event's `at` is when the reader looked, not when the game started, so rule 2 never applies to it. Rule 1 has one known miss, listed in §11.

### 5.2 Hello

| Server's session for this device | Device reports   | Server action                                                                                                                                                                                          |
| -------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| idle                             | game not running | Nothing. Replayed lines are processed as an idle replay (§5.7).                                                                                                                                        |
| idle                             | game running     | Nothing yet. Lines before the `initial` event are processed as an idle replay; the `initial` event the reader appends after this `hello` opens the session (§5.1), also after a close by rule 1 (S32). |
| running or detached              | game running     | Re-attaches. State is kept; the `initial` event that follows changes nothing.                                                                                                                          |
| running or detached              | game not running | Re-attaches and takes the replayed lines. The `initial` state event that follows them closes the session.                                                                                              |

After `restart: true` the reader starts a new stream and sends `hello` again (§2.2), so the device's current state reaches the table above before any replayed line; this is what keeps a rollback and forward safe ([10](10-delivery-plan.md) §5).

A change of `file` among the replayed lines of a running or detached session is a game exit: the session closes as for `initial` game stopped, stamped with the last line of the old file, and the lines of the new file are an idle replay until the `initial` event.

### 5.3 Server restart and the rebuild

The stored flag makes a restart safe.

1. At boot, if a session is stored as open, the server sets upstream's game-running flag before it signs in. A pipeline `user-location` frame during start-up then cannot write an API-stamped world-join row. The flag is stored with the server's MINOR; a flag written under another MINOR is ignored, and the server starts with no open session and waits for the device's `hello` ([10](10-delivery-plan.md) §5, S28).
2. When the friends list has loaded, the server rebuilds the instance and player list from the database (below).
3. The session is detached until the device says hello. Device requests are refused until the server is ready, so the rebuild has finished before any line is processed.
4. The device resends from the stored position.

Without step 2 the server would skip every `player-left` line for a player who joined before the restart (`gameLogCoordinator.js:251-255`).

**The rebuild is a fork query, not `tryLoadPlayerList`.** Upstream's watcher calls `tryLoadPlayerList` when the friends list loads (`src/stores/gameLog/index.js:164-171`, `src/coordinators/gameLogCoordinator.js:45`). It cannot serve the server:

- it reads `getGamelogDatabase`, which returns at most `maxTableSize` rows (500 by default, `src/services/database/index.js:25`) from the last day, across all game-log tables (`src/services/database/gameLog.js:6-110`). A busy instance overflows it, and a session older than a day is not found at all (S30);
- it returns at once when the game is not running (`gameLogCoordinator.js:53`), so it cannot serve a replay;
- it skips the rebuild when the location row is the oldest row returned, at index 0 (`:78`).

The server's rebuild reads the newest `gamelog_location` row that a device's log wrote (skipping the ids in `device_api_location`, as §2.1 does), then the `gamelog_join_leave` rows for that location with `created_at` at or after it, ordered by id, with no row limit and no date window. It then does what `tryLoadPlayerList` does with them (set `lastLocation`, fill the player and friend lists, fetch unknown users within the budget of §4, apply the location flows), and it works in replay mode too. On the server, the facade call `database.getGamelogDatabase`, whose only caller is `tryLoadPlayerList` (`gameLogCoordinator.js:59`), returns no rows for the server's own calls, so upstream's watcher call ends at `:60`. RPC callers still get upstream's answer; the facade tells the two apart as `server/src/feed-dedup.ts` does (`server/src/rpc-caller.ts`).

The same rebuild runs before each retry of a failed write and after a line that throws while a session is open (§4), and at a session open only under rule 2 of §5.1.1. With no session open, those recoveries restore the replay context instead (§4, §5.7).

### 5.4 Close rules for a detached session

A device can vanish without reporting that the game stopped: the PC loses power, or the desktop client is closed. The server then closes the session itself, stamped with its own time when the rule fires.

A session is closed only on evidence of play ending or of play elsewhere. Rule 2 of the earlier draft ("unreachable for 30 minutes and VRChat shows another instance") is removed: a world change while the device is cut off is not evidence the game ended, and closing then let the API path write world joins that the replay later wrote again.

| Rule | Condition                                                                                                      | Why                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1    | VRChat shows the account offline, and the device has been unreachable for 60 s                                 | The game has ended.                                                        |
| 3    | Another device reports its game running                                                                        | The account is in use elsewhere.                                           |
| 4    | VRChat presence shows the account on a non-PC platform (`android` or `ios`) for N minutes                      | The account moved to a phone or a standalone headset (PC → Quest).         |
| 5    | The seat holder is attached and reports its game running, while VRChat shows the account offline for N minutes | A device reporting a game that VRChat does not see must not hold the seat. |

- Rule 3 reads the other device's state from its `hello`, or from the `state` events and current state in batches the server refuses with `wait` (§5.5). The close is stamped with the other device's `at`, not the server's time.
- Rule 4 reads `userStore.currentUser.presence.platform`.
- N is an environment variable (§13), proposed default 10 minutes.
- Rule 5 applies to an attached session too: it closes the session and frees the seat.
- `/api/health` shows which device holds the seat. The desktop client offers a "release seat" action (`POST /api/device/release-seat`, §2), which closes the session as a close rule does, stamped with the server's time. Like the other device routes, it accepts only a bearer-authenticated desktop session; a browser can see the seat but not release it (§2).
- A close stamped with the server's time (rules 1, 4 and 5, and "release seat") records the ids of the "left" rows it writes in `device_api_location`, with kind `serverClose`, so the unseen-device cursor skips them (§2.1). Rule 3 is stamped with the other device's time and records nothing.

The account's API location is `userStore.currentUser.$locationTag`, kept current by the pipeline and the 5-minute poll.

While the account stays online, the session stays open however long the device is away. If the device was only cut off, its lines arrive later and every row is exact. Closing early would let the API path write world joins that the replay then writes again. If the device returns with the game still running after rule 1 closed its session, the `initial` event the reader appends after its `hello` opens a new one (§2.2, S32), seeded from the lines it stored while cut off (§5.1.1).

### 5.5 More than one desktop

The expected setup has one desktop client ([02](02-model.md) §9). A second one is handled like this.

- **Seat.** One account plays one game at a time. The device whose session is open holds the seat.
- **Waiting.** While a session is open, the server does not process another device's events. It replies `wait: true` and acknowledges nothing; the device keeps the events on disk and asks again every 30 seconds. They cannot be processed during the session: a `location` line, even a replayed one, resets the live instance while a session is open (`src/coordinators/gameLogCoordinator.js:184-213`). The server still reads the device's game state from the refused batch (rule 3, §5.4), and the device sends `hello` again when its game state changes. Scenario S23 covers this.
- **Hand-over.** When no session is open, waiting devices are served in the order they first asked. Their lines are processed as an idle replay (§5.7). A device that reports its game running opens a session and takes the seat.
- **Two games at once.** A second device that reports its game running while the seat holder is attached waits like any other. _Not verified here:_ VRChat is expected to end the older game when the account signs in elsewhere; the first device then reports its game stopped and the second takes over. If the seat holder is detached instead, rule 3 in §5.4 closes its session at once.
- **Caps.** The server keeps at most 16 devices per account; a `hello` from a new device beyond that is refused. `/api/health` lists the devices; a device is forgotten with `POST /api/device/forget` (§2), which, like "release seat", only a bearer-authenticated desktop session may call. Forgetting a device that holds the seat first closes its session as "release seat" does. The hash list per cursor second (§4) holds at most 1,000 entries; a device whose second exceeds it is refused and the fault shows in health. At most 8 devices wait in the queue; others are told to wait without a place and keep asking.
- **Outputs** stay per device. A desktop whose game is not running raises alerts under "Game Closed", as it does today.

### 5.6 More than one server

The desktop client can hold several servers in its switcher and connects to one at a time.

- Each server in the switcher has its own outbox, stream id and cursor on the device.
- The reader writes into the outbox of the server currently selected. Switching servers leaves the other outbox on disk. It is sent when the desktop next connects to that server, within the outbox cap (§3). Scenario S26 covers this.
- A server the desktop has not used before treats it as an unseen device and takes the log from the cursor of §2.1. See §11 for what that means when two servers belong to different accounts.

### 5.7 Replay with no session open

Lines replayed while no session is open (an _idle replay_) are processed with the server's `isGameRunning` false. Upstream's live-only branches, such as the instance reset on `location` (`gameLogCoordinator.js:187-205`), Auto Change Status and auto-accept, do not run.

- **Replay context.** An idle replay keeps its location, the file that location came from, and its player list in a per-device _replay context_, not in the shared `locationStore.lastLocation`. The API path keeps running while no session is open, and it writes the shared value: a pipeline `user-location` frame runs `runSetCurrentUserLocationFlow`, which calls `setLastLocation({...lastLocation, location, date: Date.now()})` (`src/coordinators/locationCoordinator.js:94-98`; its only caller is `src/services/websocket.js:407`). Sharing one value would keep the replay's player list under the API's location and date, and the next replayed `location` line's `runLastLocationResetFlow(dt)` would then write "left" rows for the past instance's players stamped with the API location, with times measured against `Date.now()` that can be negative, and set a negative `time` on the API row (`:144-166`). Upstream's start-up replay never calls the reset flow when the game is not running, so this mix is new.
  - Upstream's handlers read and write `lastLocation` themselves, so for each line processed with no session open, ingest saves the shared value, installs the context in its place (`locationStore.setLastLocation`), runs the line, copies the result back into the context, and restores the shared value.
  - Pipeline frames are delivered to upstream's handler between lines, never while such a line is running. The fork already wraps the server's pipeline socket (`installWebSocketUserAgentPolyfill`, `server/src/globals.ts:157`), so no patch is needed: the wrapper gains a hold on incoming frames, in order, while ingest has a line with no session open in progress. Replayed lines make no VRChat request (§4), so the hold lasts as long as the line's statements.
  - The context is stored with the cursor in the device row (§4).
- **Clear without writing.** Before a session opens, and at the end of each idle replay span, the server clears `lastLocation` without writing: it sets the empty location and player list directly, not through `runLastLocationResetFlow`, which writes "left" rows (`src/coordinators/locationCoordinator.js:128-167`). An idle `player-joined` line adds to the player list with no `isGameRunning` guard (`gameLogCoordinator.js:214-222`), and the server runs for weeks, so without this a session opening days later would write "left" rows for players from an old replay. The replay context is cleared the same way when its last past session closes and when a session opens from it (§5.1.1).
- **Past sessions.** The server tracks each past session in the replay itself, from the lines. A session is the lines of one log file. On a replayed `location` line it closes the previous instance as upstream's live path does: `runLastLocationResetFlow(dt)` for the previous location, then the new location (`gameLogCoordinator.js:188-197`). The session closes at a `vrc-quit` line, at a change of `file`, or at its last line when the replay ends and the `initial` event reports the game not running. At its close, players still present get "left" rows stamped with the time of that line, and the location row gets its time. Session semantics apply only once the replay has a location, from a replayed `location` line or from the stored or rebuilt state; without one the close clears without writing.
- **Replay state.** Because the context is stored with the cursor, a replay interrupted by a restart, a write failure or a line that throws resumes from the same state (§4). When a replay span starts in the middle of a session whose state was not stored, the server runs the rebuild of §5.3 in replay mode, into the context; that rebuild already skips server-stamped rows (§2.1).
- **SP4 compares with the desktop.** These rules are stricter than upstream's start-up replay, so the offline SP4 run (task 0.13) expects more "left" rows at the end of past sessions than the desktop wrote, and classifies them separately from unexplained differences.

### 5.8 API world joins while a PC device is behind

With no session open, the API path writes a world-join row stamped with the server's time (`runSetCurrentUserLocationFlow`, `src/coordinators/locationCoordinator.js:90-118`). This happens when the game was started before the desktop client, when a close rule has closed the session of a device that is only cut off (rule 1, §5.4), and when the account moves from PC to Quest (rule 4). If a PC device later sends the log for the same visit, the log-stamped row is written too, and the visit is in the table twice. The rule below applies to every location row ingest writes, whether its line was replayed, stored live while the device was cut off, or processed in a session.

- The server records the id of every `gamelog_location` row the API path writes, in a fork table `device_api_location`, with kind `apiLocation`. The commit gate tells these rows from ingest's by the ingest context ([05](05-commit-gate.md) §3.1). The same table holds the `serverClose` rows of §5.4; only `apiLocation` rows are ever deleted by this rule.
- When ingest writes the log-stamped row for a visit, the visit's span runs from that row's `created_at` to the next location row of the same device's lines, or to the session's close (a `vrc-quit` line, a change of file, or a state event reporting the game stopped). An `apiLocation` row for the same location whose `created_at` lies inside that span, widened by a tolerance on each side (proposed 60 s, an environment variable (§13), for the device's clock and the pipeline's lag), is the same visit. It is deleted, and clients get a `changed` message for the set `gamelog`, which they apply with the router's game-log reload ([04](04-sync-channel.md) §2, [05](05-commit-gate.md) §4). Until the span's end is known the match waits; a match is made when the span closes.
- The span bounds the rule both ways. A PC visit to instance L that ends, followed five minutes later by a Quest join to the same L, is two visits: the Quest row lies after the PC span and is kept. And an API row stamped before the log row, because the device's clock is ahead, is still inside the widened span and is removed.
- An API row that matches no log visit is kept: it is the only record of play elsewhere.
- **Kept.** A recorded id is kept while any known device's cursor is older than its row, since that device's replay can still reach it: a known device replays from its stored cursor with no age limit (§2.1, §4). It is also kept for at least 24 hours, the reach of an unseen device's cursor, which skips these rows (§2.1). After both, it is dropped. A device forgotten in health no longer counts. `serverClose` ids follow the 24-hour part only: no replay deletes them.

## 6. A row only the device can compute

One upstream flow writes a game-log row from knowledge that is not in the log. When the crash-relaunch setting is on and VRChat did not close cleanly, the desktop relaunches the game and writes an `Event` row saying so (`runRestartCrashedGameFlow`, `src/coordinators/gameCoordinator.js:195-223`).

Relaunching is a device action, so the server skips that flow (§7). The row still has to be committed by the server. The desktop's database shim turns a call to `addGamelogEventToDatabase` into a synthetic `event` line on the device channel, in place of dropping it. The server commits it through the same path as a real line. For a real line the server has already processed, the insert is ignored by the table's unique key. Scenario S17 covers this.

The manifest marks this one method "forward as a line". No other method needs it today.

## 7. Native calls on the server

The server no longer forwards native calls to a desktop. Its `AppApi`, `Discord`, `LogWatcher` and `AssetBundleManager` stand-ins return a fixed answer per method from a fork-owned table.

The answers matter where upstream branches on them. `VrcClosedGracefully` must answer `true`: otherwise the server would decide the game crashed, write a crash event and try to relaunch (`gameCoordinator.js:158-223`). The crash check reaches it through the fork's `waitForGracefulClose()` (`src/shared/utils/waitForGracefulClose.js`), which polls up to ten times a second apart; a fixed `true` ends the wait at once.

A test scans the modules the server loads for `AppApi.<name>` and the other three globals, and fails on a name the table does not list. A method upstream starts calling is then a decision at the next sync, not a silent `undefined`.

**The automatic VRChat settings backup** is the one flow found that works today only through forwarding. Upstream's loop calls `tryAutoBackupVrcRegistry` every hour (`src/stores/updateLoop.js:93-99`). On the server that loop is the one that runs, and the backup reads the registry and VRChat's `config.json` from the attached desktop (`src/stores/vrcx.js:657-705`), then stores the backup in the shared settings. With a fixed answer the server would take no backup. It would still move the shared last-backup date (`vrcx.js:773-789`), so the desktop would not take one either.

- The fork's existing early return in `tryAutoBackupVrcRegistry`, today `if (WEB)` (`src/stores/vrcx.js:774`, from `patches/other-features/automatic-vrchat-settings-backup.patch`), becomes `if (!LINUX && !WINDOWS)`. That covers the browser and the server, which set neither shell flag. The patch's message, "Automatic, server-side VRChat settings backups", is rewritten to the new intent (AGENTS.md §2, invariant 6).
- The desktop's loop calls it every hour (§8), and only on a device that can take a real backup: `AppApi.HasVRChatRegistryFolder()` is true, and the device holds the seat or reported its game running in the last 24 hours. A PC without VRChat therefore cannot take the slot with an empty backup ([09](09-tests.md) §7).
- The last-backup date moves only after the backup is stored. Today `tryAutoBackupVrcRegistry` starts `backupVrcRegistry` without awaiting it and moves the date at once (`vrcx.js:787-788`), and `backupVrcRegistry` returns silently when the registry cannot be read (`:666-668`) or the backup is refused (`:693-702`). The same patch makes `backupVrcRegistry` report whether it stored the backup, awaits it, and moves the date only on success. This adds lines to the patch's upstream function; it is listed in [10](10-delivery-plan.md) §6.1.
- The backup is taken on the PC that has the registry and stored in the shared settings, as today. Scenario S25 covers this.
- **The start-up path skips the device condition.** Upstream also calls `tryAutoBackupVrcRegistry` once at start-up, from `checkAutoBackupRestoreVrcRegistry` (`src/stores/vrcx.js:707-729`, called from `src/App.vue:87`), on a Linux host or the CefSharp build when `AppApi.HasVRChatRegistryFolder()` is true. Once the early return becomes `!LINUX && !WINDOWS`, a headless desktop on a Linux host takes a due backup at start without the seat-or-24-hours condition of the hourly call. The registry-folder check still prevents an empty backup, so the [09](09-tests.md) §7 check holds, and the backup is still taken only when due (`isAutoVrcBackupDue`, `vrcx.js:779-781`). _Decided by the owner on 10 December 2026:_ accepted. A due backup is still taken at start-up without the device condition, and the patch's message says so and why it is safe.

## 8. Outputs

- The desktop's one-second loop gains `tryAutoBackupVrcRegistry()` every hour, as upstream's own loop has it (`src/stores/updateLoop.js:93-99`), with the device conditions of §7.
- It also gains `updateDiscord()` every three seconds, as upstream's own loop has it (`src/stores/updateLoop.js:107-112`). It reads the desktop's game-log location; the API location stays upstream's fallback when there is none (`src/stores/settings/discordPresence.js:133-147`). Discord presence needs the desktop client running, as it does today: the presence goes to the Discord app on the same PC.
- `/api/agent`, `server/src/agent.ts`, the forwarding in `server/src/globals.ts` and the agent socket in `src-electron/serverConnection.js` (a fork overlay file) are removed. The replay of state setters goes with them.

A later feature that needs the server to ask a desktop for something, such as launching VRChat on a PC from a phone, should be an explicit typed command with its own allow-list. It should not be a general method tunnel.

## 9. Current Instance snapshot and the activity clock

- **Snapshot.** `src/stores/currentInstance.js` (fork-added) builds the list of players in the current instance and keeps it after the game closes. Today a desktop publishes it through the settings key `VRCX_currentInstanceSnapshot`. The server has the same live state from phase 4, so the server's instance of the store becomes the only publisher. Clients keep applying it as they do now, from the `config` message. The desktop stops publishing. Its leave times and update time come from the line being processed (§5.1, _Event time_).
- **Clock.** `server/src/shims/clock.ts` bounds a still-open activity session by the last time a desktop agent was connected. It reads the device registry instead: now while the seat holder is attached, its last contact otherwise.

## 10. What happens when

| Event                                                                               | Result                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server restarts during play                                                         | The device keeps its events, says hello and resends from `lastN + 1`. The server restores the session at boot and rebuilds it from the database (§5.3). No row is lost or written twice.                                                                                                                                           |
| Server restarts during play with more than 500 game-log rows since the location     | The rebuild has no row limit, so the player list is complete and later leaves have rows (S30).                                                                                                                                                                                                                                     |
| Network drops for a few minutes                                                     | The same, without the rebuild.                                                                                                                                                                                                                                                                                                     |
| A request times out while the server is still processing it, and the reader retries | The retry waits for the first attempt (one request per stream at a time); events the first attempt processed are skipped, the rest processed. No `restart`, nothing discarded (§2.2).                                                                                                                                              |
| The game starts days after the last session closed                                  | The session opens with an empty instance, as upstream's does; the old play's instance is not loaded (§5.1.1).                                                                                                                                                                                                                      |
| Network drops long enough for close rule 1, then returns with the game running      | The session was closed. The lines stored meanwhile are processed with no session open, into the replay context; the `initial` event the reader appends after its `hello` opens a new session seeded from that context (§2.2, §5.1.1, S32). API world joins written meanwhile are replaced (§5.8).                                  |
| The outage outlasts the outbox                                                      | The reader discards the outbox's replayable events and keeps its non-replayable ones until the server is back, then starts a new stream: the replay from the server's cursor, then the kept events newer than the replay, then an `initial` event (§3). Game start and stop times inside the replayed span are lost; §5.4 applies. |
| The desktop client restarts or its renderer reloads                                 | The stored outbox is sent first, in the same stream. Lines that `Get()` returns again are dropped by the reader before the outbox and by the cursor on the server.                                                                                                                                                                 |
| The desktop starts while the server is unreachable                                  | The reader starts LogWatcher from its own cursor and stores events. At `hello` it reads from the log only a real gap, older than the oldest stored line, and puts it ahead of the stored events; nothing stored is discarded (§3).                                                                                                 |
| The game closes, then the desktop client is closed before the server is reachable   | The stop event is in the stored outbox and is sent at the next start, with its exact time, even if the server is still unreachable at that start (§3).                                                                                                                                                                             |
| A second desktop connects while the first is in a game                              | Its events wait on its disk and are stored when the session ends (§5.5).                                                                                                                                                                                                                                                           |
| A desktop connects for the first time                                               | It replays from the cursor of §2.1. Lines already stored are dropped by the tables' unique keys.                                                                                                                                                                                                                                   |
| A desktop connects for the first time with the game running                         | The replay runs with no session open, into the replay context; the `initial` event opens the session from that context, without a database query. API rows the server wrote for the same visit do not move the cursor and are replaced. No extra "left" rows, no negative times (S31).                                             |
| The desktop client is closed, the game keeps running                                | The session is detached and kept. When the client returns, lines since the cursor are replayed and every row is exact.                                                                                                                                                                                                             |
| The desktop client is closed, then the game is closed                               | The session closes when VRChat shows the account offline, or when the replay shows a new log file. See §11.                                                                                                                                                                                                                        |
| The account moves from the PC to Quest                                              | Rule 4 closes the PC session. API-stamped world joins written meanwhile are replaced by log-stamped ones if the PC replays the same visits (§5.8).                                                                                                                                                                                 |
| The PC loses power in game                                                          | The session closes when VRChat shows the account offline.                                                                                                                                                                                                                                                                          |
| A line makes upstream's code throw                                                  | The line is logged, counted, kept in `device_dead_letter` and acknowledged; ingest continues (S33).                                                                                                                                                                                                                                |
| A database write fails on the server                                                | The line is retried after rebuilding the session, with nothing acknowledged meanwhile. After five failed retries it goes to `device_dead_letter` and ingest moves on. Ingest stops only if that insert fails too (§4).                                                                                                             |
| The device clock is wrong                                                           | Rows carry the device's time, as they do today.                                                                                                                                                                                                                                                                                    |

## 11. Limits that remain

- **Leave times after an unwatched game exit.** If the game closes while the desktop client is not running, players present at the end get their "left" row at the time VRChat showed the account offline, or at the last line of the log file if the replay shows the file changed first, not the time the game closed. Lines written in between are replayed later: joins and leaves that pair up are exact. Today those rows are usually lost.
- **Replay differs from upstream.** Past sessions in an idle replay are closed with session semantics (§5.7), which upstream's start-up replay does not do. The rows are more complete, but differ from what a desktop would have written.
- **Last session length after a restart.** The server does not run the game-started flow when it restores a session at boot, so the "last session" figure for that session is measured from the restart.
- **One game per device.** Lines from two VRChat processes on one PC are assumed not to interleave.
- **A new desktop's older play.** A desktop the server has never seen replays from the cursor of §2.1, at most the last 24 hours. Play on it before that is not recovered.
- **Servers for different accounts.** VRChat's log does not say which account played. If a desktop's switcher holds servers for two accounts, the first replay to the second server can include play from the first account (§5.6).
- **Video title after a server restart.** A `nowplaying` line that arrives after a server restart that followed its `video-play` line cannot set the title: the entry it updates is in memory (`nowPlayingEntry`, `src/stores/gameLog/index.js:108`), and the resent `video-play` insert is ignored by the unique key, so its row id is not returned ([03](03-guarantees.md) §7).
- **Duplicate suppression after a restart.** `lastVideoUrl` and `lastResourceloadUrl` (`src/stores/gameLog/index.js:110-112`, read at `gameLogCoordinator.js:282` and `:296`) are in memory. A restart resets them, so a replay can write a row an uninterrupted run would have suppressed.
- **The repeated hour.** When daylight saving time ends, the log's local times repeat for an hour. Two different lines can share a second and content hash, and a line after the change can sort before the cursor second. SP8's position cursor would remove this (§4).
- **Parse context.** A line can parse differently after `Reset()` or a restart, because LogWatcher's per-file context (the recent world name, the set of video errors already reported) starts empty. Such a line has a different hash and is processed a second time. SP8 would remove this.
- **A crashed play, then a new game with no line yet.** Rule 1 of §5.1.1 takes the replay context's file as the current play's when it is the newest file the device has sent and has no `vrc-quit` after the location. If the previous play crashed (its file has no `vrc-quit`) and the desktop starts after a new game whose log has not yet produced a parsed line, the old file still looks current, and the session opens with the old play's instance. The first live `location` line then writes "left" rows for it, stamped with the new line's time. The reader cannot name the file VRChat has open: LogWatcher does not expose it.
- **Start and stop times inside a replayed span.** After an overflow or a `restart`, kept `state` events whose times fall inside the replayed span are dropped (§3), so those sessions close at their file's last line, not at the exact stop time.
- **The tolerance of §5.8.** An API row more than the tolerance outside the log visit's span, from a device clock that is further off, is kept as a second row for the visit.
- **Time read by the game-running flow.** The values listed in §5.1 that the server cannot set from `at` without a patch keep the server's time; the now-playing ticker uses the wall clock.

## 12. What is deleted

- `server/src/agent.ts`, the agent-aware half of `server/src/globals.ts`, and `/api/agent`.
- The agent socket and its reconnect in `src-electron/serverConnection.js`. The agent socket has no preload entries; the stream relay's `streamConnect`, `streamClose` and `onStreamEvent` (`src-electron/preload.js:91-93`, a patched upstream file) are replaced by the sync and device entries of the sync relay ([04](04-sync-channel.md) §6). The `preload.js` patch is rewritten for this ([10](10-delivery-plan.md) §6.1).
- The desktop's role as publisher of the Current Instance snapshot.

## 13. Settings

The numbers below are proposals, to be confirmed by the dry run (§4.1) and by owner decision before the task that uses them. Each is an environment variable of the server, read at start-up, beside `VRCX_DB_BACKUPS` and the others in AGENTS.md §7. The names are proposed too; the plan for phase 4 may change them, and `server/README.md` lists the final ones.

| Value                                           | Proposed default | Environment variable                  | Used in |
| ----------------------------------------------- | ---------------- | ------------------------------------- | ------- |
| Lookups of unknown players caused by live lines | 30 a minute      | `VRCX_INGEST_LOOKUPS_PER_MINUTE`      | §4      |
| Lifetime of a known-missing user                | 24 hours         | `VRCX_INGEST_MISSING_USER_HOURS`      | §4      |
| N, for close rules 4 and 5                      | 10 minutes       | `VRCX_SESSION_CLOSE_MINUTES`          | §5.4    |
| Tolerance on each side of a log visit's span    | 60 s             | `VRCX_API_ROW_TOLERANCE_SECONDS`      | §5.8    |
| Settle window of the dry-run comparison         | 2 minutes        | none; removed with the dry run in 4.6 | §4.1    |
