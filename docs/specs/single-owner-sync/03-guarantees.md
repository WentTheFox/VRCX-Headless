# 03. Delivery guarantees

Part of the [single-owner sync spec](README.md). This document states, for every path data takes, what can be lost today, what the design guarantees, and what can still be lost afterwards. It also says where transactions are used and where they are not.

## 1. The principle

The database is the only durable truth. Every hop towards it has one of two things:

- a durable source to read again (VRChat's log file, the device outbox on disk), or
- an acknowledgement that is sent only after the data is stored, with a retry until it arrives.

Nothing exists only in a message. A client that misses a message reads the database again.

## 2. What the server captures with no client connected

This is the server's job and does not depend on any client.

| Data | Source | Needs a client |
|---|---|---|
| Friends' location, status, bio, avatar, online and offline (feed) | pipeline, 5-minute and hourly polls | no |
| Friend added, removed, renamed, trust level (friend log) | pipeline; reconciled against the stored list at every sign-in (`src/stores/friend.js:914-940`) | no |
| Notifications | pipeline; fetched again at sign-in and after a pipeline reconnect | no |
| Own avatar history | pipeline and poll | no |
| Own world joins when no game session is open (for example Quest) | pipeline `user-location` | no |
| Automatic replies | pipeline | no |
| Auto Change Status | server timer | needs an open game session |
| Game log: players, portals, videos, resource loads, log events | VRChat's log file on a PC | yes: a desktop client, at some point before the file is gone |

Game-log data cannot be captured without a device. The design recovers it later from the log file instead of losing it.

The server also keeps itself signed in. It watches its VRChat session and signs in again when it is lost (`server/src/session.js`). For an account with an authenticator app this needs `VRCHAT_2FA_SECRET`; without it nobody is there to type a code (`server/src/shims/modal.js:15-36`).

## 3. Guarantee per path

| # | Path | Today | Guarantee | Mechanism | From phase |
|---|---|---|---|---|---|
| 1 | VRChat to server | captured while the server is signed in and its pipeline is up | unchanged; see §7 | upstream's catch-up after a pipeline reconnect (`src/services/websocket.js:76-83`); friend-log reconciliation at sign-in; health reports sign-in state and pipeline age | 2 (health) |
| 2 | Game-log line to row | lost if the write fails; holes are permanent ([01](01-problems.md) G1, G2) | every line VRChat wrote becomes its row exactly once, if the log file still exists when the device next connects; for a device the server has never seen, its last 24 hours | §4 | 4. From phase 2 the desktop's write is retried for a minute. |
| 3 | Game start and stop to rows | lost if the one write fails (G5) | exact time when the desktop client was running at that moment; otherwise the session is closed by rule ([06](06-device-channel.md) §5.4) | outbox on disk; close rules | 4 |
| 4 | A row only the device can compute | lost if the write fails | stored once | outbox on disk ([06](06-device-channel.md) §6) | 4 |
| 5 | A user's change in a client to the database | no retry; a call site that drops its promise fails silently | applied exactly once, or the user is told it was not saved | §5 | 2 |
| 6 | A user's action in a client to VRChat (invite, status change) | no retry; a lost reply looks like a failure | sent at most once; an unknown outcome is reported and never resent blindly | §5 | 2 |
| 7 | Server to client: rows and state | a client that was disconnected stays stale until Refresh, which writes rows | a client always converges to the database, and writes nothing while doing so | sequence numbers, resume, resync ([04](04-sync-channel.md)) | 2; "writes nothing" from 3 |
| 8 | Stored data | `synchronous` is `FULL` only because that is the default of the SQLite build in Node 24.21.0 (checked locally); the fork does not set it | a write that was acknowledged survives a power loss, whatever Node ships later | `synchronous=FULL` set explicitly, with a test ([07](07-database-worker.md) §5); start-up safety copies unchanged | 0 |
| 9 | Alerts | per process | best effort, per device. Not a data path. | [02](02-model.md) §2 | n/a |

## 4. A game-log line, step by step

```mermaid
sequenceDiagram
    participant F as VRChat log file
    participant O as Device outbox, on disk
    participant S as Server
    participant D as Database
    F->>O: line read and stored
    O->>S: event n
    S->>D: INSERT row, ignored if it exists
    S->>D: store position n and the cursor
    S-->>O: acknowledged n
    O->>O: delete up to n
```

| If it stops here | What happens next | Rows for the line |
|---|---|---|
| before the line is in the outbox | the reader replays from the cursor out of the log file | one |
| in the outbox, not yet sent | sent when the server is reachable, also after the desktop client restarts | one |
| sent, server stops before the insert | not acknowledged, sent again | one |
| inserted, server stops before the position is stored | sent again; the insert is ignored by the table's unique key | one |
| position stored, reply lost | sent again; dropped because `n` is not new | one |

The server's own memory is not trusted across a failure. After a restart or a failed write it rebuilds the instance and player list from the database before it takes a line again ([06](06-device-channel.md) §5.3). Without that, a repeated line could be processed against a list that no longer matches the rows.

The outbox is on disk because two kinds of event cannot be read again from the log: a game start or stop with its exact time, and the crash-relaunch row. A line can always be read again while the file exists.

## 5. A user's change, step by step

```mermaid
sequenceDiagram
    participant C as Client link
    participant S as Server
    participant D as Database
    C->>S: write, request id R
    S->>D: one transaction with the write and a record of R with its reply
    S-->>C: reply
    Note over C,S: If the reply is lost, the client sends R again
    C->>S: write, request id R
    S->>D: R is already recorded
    S-->>C: the stored reply. Nothing is written.
```

- **Request id.** The link gives every RPC a UUID.
- **Retry.** On a network error, a timeout or a 5xx reply, the link retries with a back-off for up to 60 seconds ([04](04-sync-channel.md) §10). This is safe for writes because the server recognises the id.
- **Still running.** A repeat of a request the server is still working on waits for that run. It is not started twice.
- **Record.** The server keeps `rpc_request(id, state, reply, created_at)` in a fork-owned table and prunes it after 24 hours. A stored reply is capped at 64 KiB. A larger one is recorded as done with no body, and a repeat is answered with an empty success.
- **Database and settings writes.** The method's statements and the record are one transaction. After a crash either both exist or neither does. The database worker, built first, provides the transaction ([07](07-database-worker.md) §3).
- **Requests to VRChat that change something.** A transaction cannot span an HTTP call. The server records `pending` before the call and `done` with the reply after it. A repeat that finds `pending` with no run in progress means the server stopped in the middle. The client is told the outcome is unknown and the request is not sent again.
- **Reply after storage.** The reply is sent when every statement the call caused has settled ([07](07-database-worker.md) §3). Today many writes report success whatever the statement did.
- **Failure is visible.** If the retries run out, the call rejects as now. The link also shows one toast, so a call site that dropped its promise no longer fails silently.

Reads are retried the same way. They need no record.

## 6. Where transactions are used, and where not

| Case | Transaction | Reason |
|---|---|---|
| A user's database or settings write, with its request record | yes, one SQLite transaction | Both are local and quick. This makes a retry exact even across a server crash. |
| A game-log line, with its position | no | Processing a line can wait on the network, for example to look up a video's title (`src/coordinators/gameLogCoordinator.js:275-286`). One open transaction would hold the only writer for that time. The same result comes from the order of operations in §4: inserts that ignore a repeat, and the position stored after the rows. |
| A committed row, with its push to clients | no outbox table | If the server stops between the commit and the push, it restarts with a new epoch, every client resyncs, and the row is read from the database. |
| A request to VRChat, with a database record | not possible | Two systems. The `pending` and `done` record turns a possible double send into a reported unknown. |

One write is not repeat-safe: `addAvatarTimeSpent` adds to a total (`src/services/database/avatarFavorites.js:65-73`). Two things bound it. The server becomes its only caller, which removes the double count that exists today. And the amount comes from a timer in memory (`src/coordinators/avatarCoordinator.js:623-631`), so a repeat after a restart adds only the seconds since the restart.

## 7. What can still be lost

| Case | Why | How it is kept small |
|---|---|---|
| VRChat events while the server is down, signed out, or its pipeline is down | VRChat keeps no history of presence. A friend who went offline and came back during the gap leaves no row. Friend-list changes and notifications are caught up afterwards. | short restarts; automatic sign-in; the catch-up on reconnect; health reports both states |
| Game-log lines if VRChat deletes the log file before a desktop client next connects | The file is the durable copy. How long VRChat keeps its files was not checked. | the device reader replays as soon as it starts |
| The exact time the game closed, when no desktop client was running then | nobody saw it | the session is closed when VRChat shows the account offline ([06](06-device-channel.md) §11) |
| Time worn for the current avatar, across a server restart | the timer is in the server's memory | a statistic, not an event; the avatar history rows are not affected |
| Play on a desktop the server has never seen, from more than 24 hours before it first connects | its first connection replays one day, as upstream's own replay does | connect a new desktop once before playing on it |
| A user's change while the server stays unreachable for more than a minute | offline use is a non-goal | the user is told; nothing is lost silently |
| Alerts during a gap longer than a minute | a client that was away resyncs quietly instead of replaying old alerts ([04](04-sync-channel.md) §4) | the Feed and Game Log show everything |
| The database file itself | disk failure | start-up safety copies are on the same volume; an off-host backup is the operator's job |

## 8. Tests

Scenarios S7, S8, S10 and S17 to S24 in [09](09-tests.md) cover the paths above. A unit test asserts the connection's `synchronous` level.
