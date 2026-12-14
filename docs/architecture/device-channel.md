# Device channel

How a desktop client in headless mode sends VRChat's game log and its game state to the server, how the server turns them into game-log rows, and how it follows a game session it cannot see. The server is the only writer of game-log rows; the desktop still runs upstream's game-log flow for its own state, overlay and alerts, and its database writes are answered empty by the client database shim ([commit gate](commit-gate.md)).

```mermaid
sequenceDiagram
    participant L as LogWatcher (.NET)
    participant R as Device reader
    participant U as Upstream stores on the desktop
    participant O as Outbox files
    participant S as Server ingest
    participant C as Every client
    L-->>R: parsed line
    R->>U: the same line (only while signed in)
    R->>O: append, numbered
    R->>S: POST /api/device/events
    S->>S: addGameLogEntry, rows stored, record saved
    S-->>C: row message on /api/sync
    S-->>R: acked n
    R->>O: delete segments acknowledged
```

**Why lines, not rows.** The desktop sends parsed log lines and the server runs upstream's flow on them, rather than the desktop writing rows through a retry queue: only then can every row be rebuilt from the log after a failure, and the server learns the game state it needs for Auto Change Status, auto-accept and the Current Instance view ([decision 0001](../decisions/0001-server-processes-game-log-lines.md)). Whether the server's rows equal a desktop's for the same lines is checked with `server/scripts/gamelog-replay.ts` ([decision 0010](../decisions/0010-server-game-log-replay.md)); AGENTS.md §6.2 asks for that run when upstream changes game-log processing.

**Headless mode only.** In local mode (`src-electron/desktopMode.js`) the desktop is upstream's app and none of this is installed. `installDesktopGlobals()` (`client-desktop/shims/install-globals.ts`) replaces `window.LogWatcher` with the reader only in headless mode, and only when the preload exposes the outbox (`window.vrcxDesktopAgent.outboxRead`).

## The protocol

Schemas: `shared/protocol/device.ts`. The line type classes: `shared/protocol/game-log-types.ts`.

**Events.** A device sends one ordered stream of events, each numbered `n`, one higher than the last:

| Kind               | Content                                                            | Source                                                                  |
| ------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `log`              | one parsed line `[file, dt, type, ...args]` and a `replay` flag    | LogWatcher's live queue (`replay: false`) or a re-read of the log       |
| `notification-log` | one notification line read by `GetNotificationLog` after sign-in   | upstream's notification backfill                                        |
| `state`            | `gameRunning`, `steamVRRunning`, the device's time `at`, `initial` | the reader's one-second sample, and once after every successful `hello` |

A `log` event keeps its file name: VRChat writes one file per launch, so a new file among replayed lines is a new play.

**Routes.** All four are `POST`, served by `server/src/device/routes.ts`:

| Route                      | Reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/device/hello`        | `seat`, `cursor` (the time to re-read the log from), `lastN`, `nextN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/api/device/events`       | `{acked}`, `{acked, wait: true}` while another device holds the seat or is ahead in the queue for it, or for a notification line before the server is signed in, or `{restart: true}`. A refused batch answers 400 `{ok: false, error, index?, reason?}` (`reason: 'invalid-event'` for a schema-invalid event at `index`, `'misnumbered'` for a number that does not follow `first`). A throw while processing an event answers 500 `{ok: false, error, acked}` with the last event stored, so the records of what ran stay saved. A body over 1 MiB is refused by the HTTP layer with 413 before the route reads it |
| `/api/device/release-seat` | `{released}`: closes that device's session at the server's time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/device/forget`       | `{forgotten}`: releases the seat if held, then removes the device                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

- **Desktop sessions only.** The routes read the session from `Authorization: Bearer` and never from the cookie; a request carrying the session cookie without that header is refused with 403 before its body is read. A browser can see the devices and the seat in `/api/health` but cannot register a device, inject lines or move the seat. This holds because `/api/session/refresh` also takes only the header ([access control](access-control.md)). Test: `server/test/device/routes-auth.test.ts`.
- **Readiness.** Until the server is ready, while it shuts down, and while a restored session is being rebuilt (`DeviceChannel.holdUntil`), every device route answers 503 with `Retry-After: 5` (`server/src/http-server.ts`).
- A batch holds at most 1,000 events (`MAX_DEVICE_BATCH_EVENTS`); the reader sends at most 500, so a reader built with another cap still fits.

**Numbering and streams** (`server/src/device/stream-queue.ts`, `client-desktop/device/sender.ts`):

- A stream is one outbox, with a random id and its own numbering, kept across restarts of the desktop. The server keeps only the newest stream per device; a `hello` on a new stream resets `lastN` to 0 and keeps the device's cursor, since the cursor marks what the server has stored, not what the stream numbered.
- New events are numbered from the higher of the `nextN` the last `hello` returned and the outbox's highest number plus one. The outbox normally decides; `nextN` matters only when the outbox was lost but the stream id kept, so a number the server has taken is never reused. A write that fails gives its numbers back, so the server never sees a gap that was only a failed append.
- Against the stream's `lastN`, a batch whose `first` is `lastN + 1` is processed; an overlap (`first ≤ lastN`, a retry whose first attempt finished or whose reply was lost) skips what was processed and goes on; a gap, an unknown stream or an unknown device answers `restart`. A batch whose events are not numbered `first, first + 1, …` is refused with 400 and `reason: 'misnumbered'`, and the sender starts a new stream; a schema-invalid event answers 400 with `reason: 'invalid-event'` and its `index`, and the sender discards that event (below) before starting a new stream. A batch the server answers 413 is split: the sender halves its byte limit when it sent more than one event, and discards a single event over the limit before starting a new stream.
- **One request at a time per device.** Each device's `hello`, batches and seat actions wait for the request before them (`StreamQueue`), then answer from the `lastN` it left. Without this a retry sent after a timeout, while the first attempt is still working through its events, would run them twice or see `lastN` move under it.
- **Every batch carries the device's current game state**, so the server learns it even from a batch it refuses with `wait`.

## The desktop

### Reader

`client-desktop/device/reader.ts` is, in headless mode once the device channel has started, the only code that touches the native `LogWatcher` and the game-state calls (before that, the update loop asks `AppApi` for the game state itself). Upstream reaches it as `window.LogWatcher`; the desktop's update loop calls `reader.tick()` every second.

- **Start.** Upstream's `SetDateTill(date)` does not start LogWatcher. The first `hello` does: LogWatcher starts one second before the server's cursor (it skips lines at or before its start time), and the reader drains that first pass itself, because upstream's start-up drain needs the database, which is on the server. Upstream's own `Get()` calls are answered from what the reader read, minus the lines at or before the date upstream asked from.
- **Server down at start.** If the first `hello` fails, LogWatcher starts from the reader's own cursor, the newest line it stored, kept per server in `VRCXStorage` (`VRCX_DeviceReaderCursors`), or from now with none stored, so the game log is read while the server is down. The reader records a gap bound with it. When `hello` later succeeds, it reads the log again from the server's cursor only if that cursor is older than the bound, and puts the missing lines ahead of the unsent events (`insertAhead`): nothing above the server's `lastN` has been processed, so the unsent events can be renumbered after them. Nothing stored is discarded.
- **Watermark.** A line already stored is not stored again: `Get()` also returns live lines, and a renderer reload gets back every line since the last drain. The mark keeps the newest second's line counts and a bounded history of earlier seconds (five minutes, up to 5,000 lines and 10,000 seconds), so a live line whose time arrives earlier than the newest stored line (out of order) is stored once and its later reads are recognised. Times before the remembered window are taken as stored. The mark moves past a line only once the outbox holds it, so a failed append is retried at the next tick, and a crash re-reads the line from the log.
- **Live lines** are drained from LogWatcher on every tick, signed in or not, and stored; upstream gets them through `GetLogLines()` only while signed in, as it would from the native queue (up to 10,000 kept for it meanwhile).
- **Game state** is sampled every second from start-up, before sign-in; a change becomes a `state` event with the device's time. A change that cannot be stored yet is kept in memory, and no line is stored behind it, so a stop never lands after the next play's lines.
- **Device-only types** (`DEVICE_ONLY_TYPES`) stay out of the outbox, except `vrc-quit`, which ends a past play in a replay.
- **Replay into a new stream.** After an overflow or a `restart`, the sender asks the reader to replay from the server's cursor: `SetDateTill(cursor − 1 s)`, `Reset()`, a two-second wait for the watcher thread's pass, then `Get()` drained. The first pass after `Reset()` fills only `Get()`'s list, so replayed lines newer than anything upstream has seen are passed to upstream too.
- `Get()` would race LogWatcher's own thread, which runs `Update()` without a lock; `patches/split-seams/logwatcher-update-lock.patch` makes the thread's pass and `Get()` take one lock (`m_UpdateLock`). `Reset()` only sets a flag and interrupts the thread, whose next pass acts on it.
- A pass can reach the end of the file while VRChat is still writing a line. Upstream's `StreamReader` would return the half it can see and resume past it, so the first half is parsed as a cut-short event (a join with an empty user id, for one) and the rest is dropped; `patches/split-seams/logwatcher-whole-lines.patch` reads through `overlay/Dotnet/LogLineReader.cs`, which returns only finished lines, holds the last one back until its line ending arrives and resumes at its start. A last line a crash leaves without an ending is never emitted. Test, for both: `tests/dotnet/VRCX.Tests/LogWatcherTests.cs`.

The cursor is a time plus the hashes of the lines already processed in that second. The reader replays with upstream's `SetDateTill` and `Get()`. A cursor of byte positions in the log file was considered and rejected ([decision 0011](../decisions/0011-device-cursor-as-log-position.md)): the two limits it would remove, the repeated hour and the parse context, are rare and listed in [`docs/known-limitations.md`](../known-limitations.md), and it needed an upstream patch.

### Outbox files

The outbox is append-only files written by the main process, under VRCX's own data folder (`%APPDATA%\VRCX\device-outbox` on Windows, `~/.config/VRCX/device-outbox` on Linux), one folder per server, never in the Electron profile, which Linux keeps in `~/.cache` ([decision 0012](../decisions/0012-desktop-outbox-storage.md)).

- `overlay/src-electron/deviceOutbox.js` keeps the bytes: numbered segment files of up to 4 MiB, one record per line, each prefixed with the CRC-32 of its JSON. Each run appends to a new segment, so a line torn by a crash stays the last line of its file; on read, a torn or bad-checksum line is skipped. A durable append is fsynced before it resolves; any other is fsynced with the next batch, about every 500 ms. A segment is deleted whole, never rewritten.
- `overlay/src-electron/serverConnection.js` serves it to the renderer (`vrcx-outbox-read`, `-append`, `-trim`), and only for the active server's folder, so a page left over from a server switch cannot write another server's outbox. It also makes the device requests with the bearer token, adds the device's name (the host name) and platform to `hello`, and allows 60 s per request.
- `client-desktop/device/outbox.ts` decides what the records mean: `s` (a new stream, carrying the kept events), `e` (a numbered event), `c` (a kept event arriving while the carried ones wait for the replay), `p` (the carried events, numbered after the replay, in one record so they are placed once), `g` (a gap's lines put ahead of the unsent events; a gap too large for one record is written in parts that apply only with the last) and `d` (an event the server refused permanently, discarded durably so a new stream does not carry it back).
- **Kept events** are those the log cannot give again: `state` events and the forwarded `event` lines (the crash-relaunch row, and the photon and external-notifier events, below). They are durable, and only they survive a new stream.
- **Caps:** 100,000 events or 50 MiB. A replayable event over the caps is refused, and the sender starts a new stream. While the last replay's backlog is unacknowledged, only events after it count and the byte cap waits; a replay is never refused. Otherwise a log larger than the caps would fill the outbox at the first live line and replay for ever.

### Sender

`client-desktop/device/sender.ts` sends one request at a time:

- `hello` at start, whenever the client's `/api/sync` connection ([sync-channel.md](sync-channel.md)) reconnects, before retrying a failed request, on a new stream, after `restart`, and on a game-state change while told to wait. After every successful `hello` it appends a `state` event marked `initial` with the current state: a reconnect is not a game start, so without it a session a close rule ended would not reopen.
- Batches of up to 500 events from `lastN + 1`; a keep-alive (an empty batch) every 15 s, sent only while the outbox is empty, which tells the server the device has caught up; a retry every 30 s while told to wait; after a failure a back-off doubling from 1 s to 30 s, following the server's `Retry-After` within that cap.
- **New stream** (on `restart`, a full outbox, a refused batch, or an event discarded for 400/413): the kept events are carried, everything else is dropped, `hello` returns the server's cursor and the reader replays from it. Before starting the new stream, a refused event is discarded with a `d` record so that neither a replayable event nor a kept one is stored or sent again. Then the carried events are numbered after the replayed lines, except a `state` event at or before the newest replayed line: the replay has already closed that past play from the log, and a stop placed after it would stamp "left" rows that contradict it. `initial` events are not carried; the new stream gets its own. While the replay is pending, a replayable line is not stored (the replay reads it again). A replay that fails or is cut short by a restart is discarded and run again on another new stream.

### A row only the desktop can compute

When VRChat crashes and the desktop relaunches it, upstream writes an `Event` row saying so (`runRestartCrashedGameFlow`). Nothing in the log says it, so the database manifest marks `addGamelogEventToDatabase` `forwardAsLine` (`shared/protocol/db-manifest.ts`), and the desktop's database shim (`client-desktop/shims/database.ts`) turns the call into a kept synthetic line `['', created_at, 'event', data]` in the outbox (`client-desktop/device/forward-line.ts`). An `event` line the reader has already copied from the log is not forwarded a second time. The manifest marks the whole method, so upstream's other desktop callers of it are forwarded as kept lines the same way: the photon events (`addPhotonEventToGameLog` in `src/stores/photon.js`) and the events the external notifier sends (`src/stores/vrcx.js`), neither of which is a log line. The server stores each as any line; the table's unique key ignores a duplicate. Tests: `server/test/client-desktop/crash-line.test.ts`, `server/test/ingest/crash-flow.test.ts`, S17.

### What stays on the desktop

The server's `AppApi`, `LogWatcher`, `Discord` and `AssetBundleManager` stand-ins answer from a fixed table (`server/src/native-answers.ts`); nothing is forwarded to a desktop. `VrcClosedGracefully` answers `true`, so the server never decides the game crashed and tries to relaunch it. So the desktop's loop (`client-desktop/shims/update-loop.ts`) runs, besides the reader tick, upstream's game-running flow and `vrInit` for its own state, overlay and alerts, and the two outputs upstream's loop drives:

- **Discord presence** every three seconds, to the Discord app on the same PC.
- **The automatic VRChat settings backup** every hour, only on a device that can take a real one (`client-desktop/device/backup-gate.ts`): `AppApi.HasVRChatRegistryFolder()` is true, and the device holds the seat or ran the game in the last 24 hours (`VRCX_lastGameRunningAt` in `VRCXStorage`, written at most once a minute). The backup and its last-backup date are shared settings, so a PC without VRChat must not take the slot. `patches/other-features/automatic-vrchat-settings-backup.patch` makes `tryAutoBackupVrcRegistry` return at once on the server and the browser (`!LINUX && !WINDOWS`) and move the date only once a backup is stored. Upstream's one start-up call of it (`checkAutoBackupRestoreVrcRegistry`) skips the device condition; the registry-folder check and the due date still apply. Test: S25.

## The server

`serve` wires it together in `server/src/ingest/serve-ingest.ts`: the channel (`server/src/device/channel.ts`: registry, seat, sessions, per-device queue, health), the ingest sink, the lookup budget, the pipeline frame hold, the close rules, the boot restore and the Current Instance publisher.

### Registry and cursor

`server/src/device/registry.ts` keeps the `device` rows in memory. At most 16 devices; a `hello` from a 17th is refused with 409 until one is forgotten. The cursor in a `hello` reply is the device's `cursor_second`, or for a device with none the unseen-device cursor (`server/src/device/cursor-query.ts`): the later of 24 hours ago and the newest game-log row a device's log wrote. "Newest" follows upstream's `getLastDateGameLogDatabase` (the highest `id` of each of six tables, then the latest time) but skips the rows the server stamped with its own clock (`device_api_location`): an API world join stamped a moment after the game logged the same join would otherwise put the cursor after the log's own join line, and the visit would never be stored from the log. Lines another client already stored are dropped by the tables' unique keys (S24).

After each `log` event the record holds the newest second processed (`cursor_second`, never moved back by an older line) and how many times each line, by hash, was processed in that second (`cursor_hashes`). A replayed line older than that second, or in it and already counted, is dropped; `replay_matched` counts the matches of the current replay so two identical lines in one second are each processed once, also across a restart. A replay's lines are numbered one after another, so a replayed line whose number does not follow the last one (a new replay, a desktop's reconcile of a gap, or one after a state event) starts the matching afresh (`followReplay` in `server/src/ingest/device-ingest.ts`). A reconcile whose lines happen to follow a replay in number is the case this misses ([`docs/known-limitations.md`](../known-limitations.md)). Live lines are never compared with a time to drop them, so a clock change on the device cannot; they count only toward the 1,000-line limit of the cursor's second.

### Processing a line

`server/src/ingest/device-ingest.ts` handles one event at a time per device. For a `log` line:

1. A replayed line the cursor has already counted is dropped (above).
2. A line in the cursor's second once that second counts 1,000 lines is set aside as an `overflow` dead letter (below).
3. With "game log disabled" on, the line is acknowledged and the cursor moves, as upstream returns at once.
4. A `notification` line goes to the fork's game-log notification source (`handleGameLogNotification`); so does a `notification-log` event, which moves `n` but not the cursor. Until the server is signed in to VRChat the source does nothing, so both are answered `wait` and stay in the device's outbox, with the lines after them.
5. Device-only types are not passed on; a replayed `vrc-quit` ends the play in the replay context.
6. Otherwise the server parses the line with `parseRawGameLog` and calls upstream's exported `addGameLogEntry(line, location)` itself, not the live path `addGameLogEvent`, whose private queue swallows a failure. `location` follows a copy of upstream's two callers (`server/src/ingest/location-rule.ts`): the store's location while a session is open, otherwise the location carried in the replay context. `server/test/contract/ingest-location.test.ts` hashes upstream's two callers (and `getLastDateGameLogDatabase`, which the unseen-device cursor copies), so a change fails until the copy is checked.
7. The line runs in its own database scope and ingest context (`server/src/ingest/context.ts`), and is done when every statement it caused has settled ([database worker](database-worker.md)).

**Unknown players.** Upstream's `player-joined` handler fetches a player it has not cached. A replayed line makes no such request: the request layer answers it with a local failure, `skipped: replayed line`. A live line's lookups share a budget of `VRCX_INGEST_LOOKUPS_PER_MINUTE` (default 30), and a user VRChat answered 404 for is not asked again for `VRCX_INGEST_MISSING_USER_HOURS` (default 24) (`server/src/ingest/lookup-budget.ts`). A refused lookup is marked handled, so it raises no unhandled rejection. Measured against the fake VRChat in `server/test/ingest/lookups.integration.test.ts`: no player is asked for twice.

### What commits as what

A line runs as upstream writes it: each statement commits on its own, not in one transaction with the line's other rows or with its place in the stream.

- **Rows** are announced to clients by the commit gate as `row` messages once their write is stored, not when the line ends ([commit gate](commit-gate.md)), and only while every earlier statement of the line's attempt has succeeded: a row stored after one failed is not announced ([`docs/known-limitations.md`](../known-limitations.md)). `server/test/ingest/published-rows.test.ts` checks that every stored row is announced exactly once, also when a later write of the same line failed and the line ran again.
- **The stream position.** Once the line has settled, the stream queue saves the device's record (`lastN`, the cursor, the replay context) in one statement before the next event runs (`server/src/device/store.ts`, `putDevice`). The batch reply follows the last event.
- **A killed server** runs the line it was in again when the desktop resends it. Its rows are kept once by the tables' unique keys, and an ignored insert returns no row, so nothing is announced twice. What it does besides storing rows (an alert, a lookup) can happen twice. `server/test/ingest/idempotent.property.test.ts` kills a second server process on a random event at its first write, before and after the record's save, and with a failing write, and checks the rows.
- **A game start or stop** saves the session flag only after its game flow ran (`Seat.open` and `Seat.close` leave the save to the caller), so a server killed in between runs the whole change again rather than restoring a session whose game never opened.

### A line that cannot be processed

Upstream's handlers run on text other players control (a video URL, a display name), and some of it makes them throw. A throw that stopped ingest would stop it at the same line for ever, so failures are told apart and set aside as dead letters in `device_dead_letter`, kept 30 days and counted per device and kind in `/api/health`:

| Kind       | When                                                               | What the server does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threw`    | upstream's code throws (`decodeURI` on a malformed video URL, S33) | Logs it, stores the dead letter, acknowledges the line. As on a desktop, the rows it wrote and the state it left stay, and the next line starts from them, with two exceptions: it opens no API-join visit, since its world join may not be stored and the visit's end would delete the API's row with none of the log's in its place; and a line that ends a file or quits still ends the play. Only game-log lines keep what they left: a rebuild, a game start or a stop that throws is put back. Not retried: it would throw the same way.                                                                                                                                                |
| `storage`  | a statement the line caused fails                                  | Puts back the state from before the line (the replay context, or in a session the shared `lastLocation` and travel destination, and upstream's in-memory video, media URLs and "Now Playing" memory (`patches/split-seams/now-playing-line-memory.patch`), and takes back only the notifications the attempt recovered, so another notification the pipeline delivered, or one a client marked seen, meanwhile stays as it is, `server/src/ingest/line-memory.ts`) and runs the line again, after 1, 2, 5, 15 and 30 s. Then stores the dead letter and acknowledges. Retrying on the state the failed attempt left would, for example, find a leaving player already gone and write nothing. |
| `overflow` | the cursor's second already counts 1,000 lines                     | Stores the dead letter, unprocessed, and acknowledges. Refusing would hold the stream on that line for good.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

The dead letter is stored before the line's place in the stream. If the dead letter itself cannot be stored, ingest stops for that device: the request fails, nothing more is acknowledged, the device keeps its events, and health shows the fault until a line gets through. Tests: `server/test/ingest/failures.test.ts`.

## Sessions

The server tracks a session per device from what the device reports (`server/src/device/session.ts`), and stores whether one is open.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: state event, game running
    Idle --> Running: keep-alive, game running at hello and now (backstop)
    Running --> Detached: no contact for 60 s
    Detached --> Running: any request from the device
    Running --> Idle: game stopped, new log file in a replay, close rule, seat released
    Detached --> Idle: game stopped, new log file in a replay, close rule, seat released
```

- **Opens** on a `state` event reporting the game running, an `initial` one or a change. A `hello` alone does not open one: the lines before the `initial` event belong to the replay. As a backstop for a reader that sent no `initial` event, a keep-alive opens an idle session when the device's last `hello` and the batch both report the game running and the seat is free; that open is stamped with the server's time.
- **Closes** on a `state` event reporting the game stopped (stamped with the device's `at`; an `initial` one with the last line the server has, since the device was not watching), on a new log file among replayed lines (stamped with the old file's last line), by a close rule, or by "release seat" (the status bar's seat line, `overlay/src/components/HeadlessServerStatus.vue`).
- **The seat** (`server/src/device/seat.ts`): the device whose session is open holds it. Every other device's events are answered `wait` and stay on its disk; they cannot run during the session, because a `location` line, even a replayed one, would reset the live instance. Once no session is open, waiting devices are served in the order they first asked: at most 8 places, and a place is lost after 2 minutes without asking (S23).

### Open: the game and the seed

`openGame` in `device-ingest.ts` does nothing with the game log disabled (nor does `closeGame`). Otherwise it clears `lastLocation` without writing, so `runLastLocationResetFlow`, which it runs next, finds no instance of an earlier play to end, then runs upstream's `runUpdateIsGameRunningFlow(true)`, then sets `$online_for` and `$previousAvatarSwapTime` to the device's `at`. The server's `isGameRunning` is then real: `runSetCurrentUserLocationFlow` takes its own early return, so the API path writes no world join of its own, and Auto Change Status and auto-accept use the game-log location.

The instance is seeded by `decideSeed` (`server/src/device/seed.ts`); loading an earlier play's instance would make the first world change write a "left" row of days for every player re-added and overwrite the old visit's length:

1. **The replay context**, when it holds a location with no `vrc-quit` after it: a new log file or a quit ends the context's play, so a location still held is the current play's. This covers a first connect with the game running (S31) and a reconnect after a close by a rule or a person (S32, below).
2. **The database**, for a start the device saw (not an `initial` event, whose time is when the reader looked), when the newest location row a device's log wrote is at or after the start. The instance is rebuilt from the rows (below).
3. **Otherwise nothing**: the session starts with no instance, as upstream's does, and the first `location` line sets it.

The decision is logged and shown in health as `seed`. A SteamVR change in an open session runs the game-running flow with the new value.

### Close

`closeGame` runs `runLastLocationResetFlow(at)` (the "left" rows and the location's time, stamped with the close's time), ends the API-join visit, runs `runUpdateIsGameRunningFlow(false)` (whose own reset then finds nothing), and stores the session's length to the close's time (`VRCX_lastGameSessionMs`, `VRCX_lastGameOfflineAt`) and `$offline_for`. A close stamped with the server's time (a rule or "release seat") saves the device's record once the game has closed, so a restart reopens from what the close left (`server/src/device/channel.ts`), and runs with `serverClose` set, so its "left" rows are recorded in `device_api_location` and the unseen-device cursor skips them.

**The location a server close keeps.** A close by a rule or a person does not know the game ended in that instance, so the replay context keeps the location, world name and date, and drops the players, whose stays the close ended with "left" rows. When the device comes back with the game still running, its `initial` event reopens the session seeded from that context (rule 1): a player who then joins and leaves is stored in the instance the device is still in, and the reopened session writes no API world join. Test: S32 in `server/test/scenarios/device.integration.test.ts`.

### Close rules

`server/src/device/close-rules.ts` ends a session the device can no longer end itself (a PC that lost power, a desktop client closed), checked every 30 s and whenever the account's presence changes. Only on evidence that play ended or moved, never because the device is merely away: a device that was only cut off sends its lines later and every row is exact, and closing early would let the API path write world joins the replay writes again.

| Session  | Condition                                                                                | Stamped with             |
| -------- | ---------------------------------------------------------------------------------------- | ------------------------ |
| Detached | VRChat shows the account offline                                                         | the server's time        |
| Detached | another device in contact in the last 60 s reports its game running                      | that device's state time |
| Detached | VRChat shows the account on `android` or `ios` for `VRCX_SESSION_CLOSE_MINUTES` (10)     | the server's time        |
| any      | the device reports its game running while VRChat shows the account offline for N minutes | the server's time        |

A rule is checked again in the device's turn before it closes, since the device may have come back. After a rule closes a session, the keep-alive backstop does not reopen it; the device's next `hello` and `initial` event can. Tests: `server/test/device/close-rules.test.ts`, S10, S32.

### Server restart

1. At start-up, before the server signs in, a session stored open sets upstream's game-running flag without running the flow (`restoreAtBoot`, `server/src/ingest/boot-restore.ts`), so a pipeline world change during start-up writes no API world join. The session is detached until its device says hello. A session stored under another server MINOR is ignored (`session_minor`, `DeviceRegistry`): the device's next `hello` and `initial` event say whether its game is running.
2. Device requests are answered 503 until the instance is rebuilt, which waits up to 60 s for the friends list (so friends in the instance are marked), and is made again once the list loads if it was not ready.
3. The rebuild (`server/src/device/rebuild.ts`) runs only if the stored context was in an instance, and takes that context's player list, saved with the cursor in one statement, with who is a friend read again. The rows cannot always say who is there: upstream's unique key (`created_at`, `type`, `display_name`) keeps one of two "left" rows of a player in one second, so a leave, a rejoin and a leave in that second read as a player still present. Only a context saved before contexts held a visit is rebuilt from the rows: the rebuild reads the newest `gamelog_location` row a device's log wrote, skipping recorded API joins, then every `gamelog_join_leave` row for that location from it, in id order, with no row limit and no date window, both only up to the device's cursor, and builds the player list as upstream's `tryLoadPlayerList` does. Upstream's loader cannot serve: it reads at most `dbVars.maxTableSize` rows (500 by default) from the last day (S30), skips the rebuild when the location is the oldest row it read, and returns at once when the game is not running. So the server answers its own calls of `database.getGamelogDatabase` with no rows (`server/src/device/server-player-list.ts`); a client's call gets upstream's answer. `server/test/contract/gamelog-database-callers.test.ts` pins that the loader is the method's only caller.
4. `$online_for` is set to the stored `session_started_at`, so the session's length counts from the game's start, not the restart. The device resends from `lastN + 1` (S7, S18).

### Lines with no session open

Lines processed while no session is open (a start-up replay, lines stored while cut off, another device's past play) run in the device's **replay context** (`server/src/ingest/replay-context.ts`), not in the shared `locationStore.lastLocation`, which the API path keeps writing meanwhile: sharing it, a replay's player list would sit under the API's location, and a later replayed world change would stamp "left" rows with it and with negative times. For each such line the shared value is saved, the context installed, the line run, the result copied back and the shared value restored, in one turn shared by every device. The pipeline's incoming frames are held meanwhile and delivered in order afterwards (`holdIncomingFrames`, `server/src/globals.ts`). The server's `isGameRunning` stays false, so upstream's live-only branches (Auto Change Status, auto-accept) do not run. The context is stored with the device's record, so a replay interrupted by a restart or a failure resumes from the same state.

The context follows the device's plays itself, more completely than upstream's start-up replay, which closes nothing ([decision 0010](../decisions/0010-server-game-log-replay.md)): a `location` or `location-destination` line ends the previous instance, its "left" rows and time stamped with the line's time; a play ends at a replayed `vrc-quit` and at a new log file (stamped with the last line of the old one), at the game reported stopped (the device's time) and at an `initial` event reporting it stopped (the last line). An end with no location clears the context without writing. Tests: `server/test/ingest/past-sessions.test.ts`, `replay-context.test.ts`.

## API world joins while a desktop is behind

With no session open, the server writes a world join from VRChat's API stamped with its own clock: when the game started before the desktop client, after a close rule, or on Quest. The commit gate's `afterWrite` hook (`server/src/device/api-rows.ts`) records the id, time and signed-in account of each such row as `apiLocation`; a row written in an ingest context, or by a client, is not recorded. The record is a separate statement from the insert: a crash between them leaves one visit's API row unrecorded, which can at worst start an unseen device's replay after its join and keep the API row beside the log's.

When the device's log later brings the same visit, each world join a line writes opens a visit, kept with the context, that ends at the device's next world join, a `vrc-quit`, a new log file or the game stopped. Then an `apiLocation` row of the same account, to the same location, stamped inside the visit widened by `VRCX_API_ROW_TOLERANCE_SECONDS` (default 60) on each side, is the same visit: it and its record are deleted in one transaction, and clients get `changed: gamelog` (`server/src/ingest/api-row-cleanup.ts`). The visit bounds the match both ways: a Quest join to the same instance after the PC's visit ended is kept, and so is an API join no visit matches, the only record of play elsewhere. Test: `server/test/ingest/api-row-cleanup.test.ts`, S9.

Pruning runs at start and hourly (`pruneDeviceTables`): dead letters after 30 days, `serverClose` records after 24 hours, and any record whose row is gone. An `apiLocation` record is kept as long as its row exists: nothing in the row says the server wrote it, and a rebuild that took an old API join for the log's would open a visit on it.

## Other consumers of the device state

- **Current Instance.** The server's instance of `overlay/src/stores/currentInstance.js` is the only publisher of `VRCX_currentInstanceSnapshot`, with its clock set to the time of the device event being run (`server/src/ingest/event-clock.ts`), so leave times are when the game saw them, not when a late line arrived. Every client's store is a subscriber (`setPublisher(false)`, `client-web/shims/current-instance-sync.ts`): it builds no snapshot from its own state and shows the published one, even on a desktop whose game runs, since the server may be following another desktop that holds the game seat.
- **Activity clock.** `server/src/shims/clock.ts` bounds a still-open activity session by the device registry: now while the seat holder is attached, its last contact otherwise; with no session open, the newest last contact of any desktop, and before any desktop is known, the time the server started.
- **Health.** `/api/health` lists each device (stream, `lastN`, cursor, session state, seed, seat, game state, dead letters by kind, fault) and the seat with its waiting queue (`DeviceChannel.health`).

## Fork tables

Created by `ensureDeviceTables` (`server/src/device/tables.ts`) at every start, as the server creates `cookies`; upstream's migrations know nothing of them:

| Table                 | Holds                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `device`              | one row per desktop: name, platform, last contact, stream, `last_n`, `next_n`, cursor second and hashes, replay matches, replay context, session flag with its MINOR and start. An older table also has an unused `cursor_positions` column |
| `device_dead_letter`  | lines set aside, with kind, error and attempts                                                                                                                                                                                              |
| `device_api_location` | server-stamped game-log rows: `apiLocation` (a `gamelog_location` id) and `serverClose` (a `gamelog_join_leave` id), keyed by kind and id, with the account                                                                                 |

They are expected differences when comparing schemas (AGENTS.md §6.3).

## Changing it

| To change                          | Edit                                                                                        | Guarded by                                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The wire format                    | `shared/protocol/device.ts` (both ends depend on it)                                        | `server/test/device/*.test.ts`, `server/test/client-desktop/sender.test.ts`                                                                                                         |
| A line type's class                | `shared/protocol/game-log-types.ts`                                                         | `server/test/contract/game-log-types.test.ts` (fails on an unclassed `case` label of `addGameLogEntry`)                                                                             |
| What the reader reads or forwards  | `client-desktop/device/reader.ts`                                                           | `server/test/client-desktop/reader.test.ts`, `real-channel.test.ts`, the harness's fake LogWatcher                                                                                  |
| Outbox format, caps, durability    | `client-desktop/device/outbox.ts`, `overlay/src-electron/deviceOutbox.js`                   | `outbox.test.ts`, `outbox-files.test.ts`, `server/test/server-connection-device.test.ts`                                                                                            |
| Registry and cursor                | `server/src/device/registry.ts`, `cursor-query.ts`                                          | `registry.test.ts`, `cursor-query.test.ts`, S24                                                                                                                                     |
| Dead letters, pruning, fork tables | `server/src/device/store.ts`, `tables.ts`                                                   | `tables.test.ts`, `failures.test.ts`                                                                                                                                                |
| A forwarded line                   | `shared/protocol/db-manifest.ts` (`forwardAsLine`), `client-desktop/device/forward-line.ts` | `crash-line.test.ts`, `server/test/ingest/crash-flow.test.ts`, S17                                                                                                                  |
| Numbering, batches, seat admission | `server/src/device/stream-queue.ts`, `seat.ts`                                              | `stream-queue.test.ts`, `seat.test.ts`, S23                                                                                                                                         |
| How a line runs, failures, cursor  | `server/src/ingest/device-ingest.ts`                                                        | `server/test/ingest/device-ingest.test.ts`, `failures.test.ts`, the idempotent-ingest property                                                                                      |
| Session open, close, seed, rebuild | `server/src/device/session.ts`, `seed.ts`, `rebuild.ts`, `device-ingest.ts`                 | `session*.test.ts`, `seed.test.ts`, `rebuild.test.ts`, `server/test/contract/game-running-flow.test.ts` (pins upstream's flow order the tests' stand-in copies), S7, S8, S30 to S32 |
| Close rules and their timings      | `server/src/device/close-rules.ts`                                                          | `close-rules.test.ts`, S10                                                                                                                                                          |
| API join replacement               | `server/src/device/api-rows.ts`, `server/src/ingest/api-row-cleanup.ts`                     | `api-row-cleanup.test.ts`, `server/test/device/api-rows-without-sync.test.ts`, S9                                                                                                   |

**The outbox outlives an update.** A desktop that updates finds the previous build's outbox and reads it, and neither the outbox nor `shared/protocol/device.ts` carries a format version. `isRecord` in `client-desktop/device/outbox.ts` skips a record of an unknown kind or shape without counting it among the damaged lines, so a change to a record kind or an event's shape must still read the records the previous build wrote, or the events in them are lost unseen.

End-to-end, `server/test/scenarios/device.integration.test.ts` runs the real `serve` against the fake VRChat with a scripted device (`server/test/harness/scripted-device.ts`) for S7 to S10, S17, S18, S23 to S26 and S30 to S33 ([testing](testing.md)).

Settings, all read at start-up and listed in `server/README.md`: `VRCX_SESSION_CLOSE_MINUTES`, `VRCX_API_ROW_TOLERANCE_SECONDS`, `VRCX_INGEST_LOOKUPS_PER_MINUTE`, `VRCX_INGEST_MISSING_USER_HOURS`. The other numbers (60 s detach, 16 devices, 8 waiting places, 1,000 lines a second, 500 per batch, outbox caps, retry delays) are constants beside the code that uses them.

## Limits

What this design cannot do exactly (unwatched exits, the repeated hour, parse context after a reset, side effects of a line run twice, notifications before sign-in, and others) is listed under "Game log from the desktop" in [known limitations](../known-limitations.md).
