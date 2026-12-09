# 07. Database worker

Part of the [single-owner sync spec](README.md). This document specifies how SQLite moves off the server's event loop. It depends on nothing else in the plan and is built first, because the guarantees in [03](03-guarantees.md) rely on it ([10](10-delivery-plan.md) §1). It is phase 1 of the plan, tasks 1.1 to 1.6; the explicit `synchronous=FULL` is task 0.3 and lands earlier, in the shim as it is today (§5).

| Task | What                                                                                                  | Where    |
| ---- | ----------------------------------------------------------------------------------------------------- | -------- |
| 1.1  | Writer worker, gateway, transaction ownership, fence                                                  | §2, §3   |
| 1.2  | Fork modules and the long-running CLI commands (`serve`, `pipeline`, `login`) through the gateway     | §4, §10  |
| 1.3  | Pragmas, maintenance, shutdown order                                                                  | §5, §2.2 |
| 1.4  | Settled statements, provisional `user` allow-list, one transaction per user write once SP7 has passed | §3       |
| 1.5  | Delete the pacer                                                                                      | §8       |
| 1.6  | Read worker, only if the measurement in §6 fails                                                      | §6       |

## 1. Why a worker

`node:sqlite` is synchronous, and Node 24 has no asynchronous API for it; one is proposed and not merged [38][40]. Every statement therefore runs on the thread that also serves the pipeline, the timers and every client. The pacer bounds a run of statements to 50 ms slices. It cannot split one slow statement.

A worker thread is the way to get the calls off the loop with the driver Node ships.

```mermaid
flowchart LR
    UP["Upstream data layer<br/>src/services/database"] --> SQ["window.SQLite<br/>(contract unchanged)"]
    FK["Fork modules<br/>caches, API keys, cookies"] --> GW
    SQ --> GW["Gateway, main thread<br/>order, transactions, timing"]
    GW -->|"message per statement"| WW["Writer worker<br/>the server's read-write connection"]
    HB["Lock heartbeat worker"] -.->|"fence flag<br/>(shared memory)"| WW
    WW --> DB[("VRCX.sqlite3")]
    RPC["Client read over RPC"] -.->|"optional"| RW["Read worker<br/>read-only connection"]
    RW -.-> DB
```

The writer worker is the long-running server's only read-write connection. It is not the only read-write connection to the file: short CLI commands open their own while `serve` runs (§10).

## 2. Writer worker

One `worker_threads` worker owns the server's read-write connection (task 1.1).

- **Contract.** The main thread keeps the `window.SQLite` contract, which is already asynchronous (`src/services/sqlite.js` is its only caller). Each call becomes a message. Row shape, parameter coercion and the pragmas stay as `server/src/shims/sqlite.ts` has them (AGENTS.md §3.3).
- **Order.** The worker handles messages first in, first out. The gateway decides which message it sends next (§3.4); within one caller, statements keep the order they were issued in.
- **Errors.** The driver's message text is passed through unchanged, because `handleSQLiteError` matches on it.
- **Prepared statements** are cached in the worker by SQL text, in a bounded LRU cache, and only for statements that have parameters. Upstream inlines values into the SQL in places, so the text of those statements is new on every call: `saveMutualGraphSnapshot` builds its `DELETE` and `INSERT` lists from the data (`src/services/database/mutualGraph.js:58-99`), and `addFriendLogHistoryArray` does the same (`src/services/database/friendLogHistory.js:44-84`). An unbounded cache keyed by SQL text would grow with every such call.
- **Rows** cross the thread boundary by structured clone. They are arrays of primitives; a clamp on large reads (§4) bounds the worst case. The deserialisation still happens on the main thread (§9).
- **Worker exit.** If the worker dies, the server exits with a non-zero code and its supervisor restarts it. Respawning inside the process could resume in the middle of a transaction.
- **Other commands.** The short CLI commands keep a direct in-process connection (§10). `serve`, `pipeline` and `login` use the worker and gateway (task 1.2).
- **Single-writer lock and start-up backup** are unchanged. The backup runs before the worker opens the file. The lock's heartbeat already runs in its own worker thread (`server/src/lock-heartbeat-worker.ts`).
- **SQLite version.** At start-up, before it opens the file, the server checks `process.versions.sqlite` is 3.51.3 or later and refuses to start otherwise. The check is unconditional, not only when the read worker is built: a short command's connection beside `serve` is already a second connection to the WAL file (§6, §10).
- **Node floor.** The SQLite floor replaces the documented Node floor. `server/README.md:84` and `docs/known-limitations.md:16` say the server alone needs Node 22.5 or later (`node:sqlite` with `setReturnArrays`); task 1.1 rewrites both to name the SQLite floor and the Node versions that bundle it. The `engines` floor is Node 24.15.0 (`package.json:43`, `server/package.json:30`). Node 24.21.0 bundles SQLite 3.53.4 (§6); whether 24.15.0 bundles 3.51.3 or later is not checked here. _Open question:_ raise `engines` to the first 24.x release that bundles 3.51.3, or rely on the start-up check alone. Recommended: raise it, so an install on an older Node fails at `pnpm install` rather than at start-up, and keep the check.

### 2.1 Fence

Losing the lock fences the database today: `fenceSQLite` (`server/src/shims/sqlite.ts:92`, called from `cli.ts:267`) makes every statement fail from then on, queued ones included, and shutdown skips the flush (a18dcdd8). The heartbeat worker reports the loss to the main thread with a message (`lock-heartbeat-worker.ts:12`), and the main thread sets the fence.

With a writer worker that is not enough. A fence sent to the writer as a message would queue behind the statements already posted to it, and they would all run first. So the fence is a flag in a `SharedArrayBuffer` that both workers hold:

- The heartbeat worker sets it itself (`Atomics.store`) the moment it finds the lock lost, before it tells the main thread.
- The writer worker reads it (`Atomics.load`) before every statement. Once it is set, every statement fails with the fence's error, queued and later ones included.
- A `COMMIT` (or `RELEASE` of the outer transaction) with the flag set is refused: the worker rolls the transaction back instead. An open transaction is never committed after a fence.
- Shutdown does not wait for the worker's queue when the fence is set (§2.2).

What the flag cannot do: a statement that is already running when the flag is set finishes, and if it runs outside a transaction it commits. The fence also starts only when the heartbeat notices the loss, at most `HEARTBEAT_MS` (10 s, `server/src/lock.ts:82`) after it happened. Both are true of today's fence too.

**The lock comes first.** The flag must exist, and the lock must be held, before the writer opens the file. The main thread creates the `SharedArrayBuffer` and passes it to both workers when it starts them. `serve` already takes the lock before it opens the database (`server/src/cli.ts:668-670`, `:758`), but `pipeline` opens it first and takes the lock after (`:546-550`). Task 1.2 reorders `pipeline` so that every long-running command waits for and takes the lock, then starts the writer.

**When the heartbeat runs on the main thread.** If the heartbeat worker cannot start, fails or exits, the lock is refreshed from the main thread instead (`beatOnMainThread`, `server/src/lock.ts:507-515`, reached from `:539`, `:547` and `:556`). The main thread then sets the flag when it finds the loss, so the fence waits for the main thread's event loop, as it does today. The guarantee above holds only while the heartbeat worker runs; the fallback is logged at `warn` and shown in health.

Tests: a fence set while statements are queued in the worker runs none of them; a fence set inside an open transaction rolls it back at `COMMIT`; the flag is set by the heartbeat worker without the main thread's event loop running (the main thread is blocked in the test).

### 2.2 Shutdown

Task 1.3. Shutdown runs in this order:

1. Stop accepting HTTP requests and close the sockets, as `serve` does today (`server/src/cli.ts:855-867`).
2. Stop the producers: the pipeline socket, the session supervisor (`superviseSession`, `server/src/session.ts:267`), the session-restore retries (`scheduleSessionRestoreRetries`, `:179`) and the fork's timers (backfills, cache writers, checkpoint). Device ingest finishes the line it is on. Today `serve` discards the stop functions that `superviseSession` and `scheduleSessionRestoreRetries` return (`server/src/cli.ts:774`, `:790`); task 1.3 keeps them and calls them here.
   - Upstream's update loop has no stop: it re-arms itself with `setTimeout` after every tick (`src/stores/updateLoop.js:143`, noted at `server/src/session.ts:126`), and stopping it would need a patch. It is stopped in effect: from this step the gateway refuses its statements, and its own `catch` (`updateLoop.js:139-142`) logs each refusal and re-arms. _Open question:_ accept one logged error per tick until exit, or give the refusal a shutdown error that the server's log skips. Recommended: the shutdown error, so the last seconds of a log do not hide a real failure.
3. Drain the gateway with a deadline (5 s). New work is refused from step 2 on. Statements still held when the deadline passes fail with a shutdown error; an open transaction is rolled back.
4. Ask the worker to close its connection, and wait for it to confirm. If it does not confirm within a second deadline, `terminate()` it.
5. Release the lock, then exit.

This replaces the flush the pacer needs today (`flushPacedSQLite`, §8). If the lock was lost, steps 3 and 4 do not wait: the fence fails everything anyway.

**A long statement at shutdown.** Docker sends `SIGKILL` 10 s after `SIGTERM` by default, and the fork's images set no other stop timeout. A `VACUUM` or a large checkpoint still running then is killed with the process. SQLite's own recovery covers it: a `VACUUM` is one transaction, so the next open sees the database as it was before it, and an interrupted checkpoint leaves the WAL to be replayed. Nothing acknowledged is lost. The lock file is left behind. The next start takes it over by the existing stale-lock rules (`server/src/lock.ts`): at once when the pid check can tell the old process is gone, and otherwise once the heartbeat is older than `STALE_AFTER_MS` (60 s). So a kill in the middle of a vacuum can delay the next start by up to a minute. Maintenance requested after step 2 is refused rather than started.

Tests: shutdown with statements held, with an open transaction, and with a worker that does not confirm close; the lock is released only after the worker has closed or been terminated.

## 3. Gateway

The gateway is the main-thread half. It adds what the bare worker does not give: transaction ownership, settled statements, one transaction per user write, a priority order, and timing.

### 3.1 Scopes

Both transaction ownership and settled statements need to know which statements belong to which piece of work. The pacer already tracks this (f61b7283, d94f0f28): a transaction belongs to the `database` facade call that issued its `BEGIN`, through an `AsyncLocalStorage` scope that `scopeDatabaseCalls` installs (`server/src/shims/sqlite-pacer.ts`, called at `server/src/db.ts:85`). `scopeDatabaseCalls` moves into the gateway module under `server/src/db/` in task 1.1, before the pacer is deleted in 1.5.

The rules for a scope:

- **A piece of work's statements are those issued before the method's promise settles.** When it settles, the gateway closes the scope. A statement that arrives later carrying a closed scope's id is treated as a separate caller: it does not own the transaction and is not waited for.
- **Background work started inside a facade call leaves the scope.** `AsyncLocalStorage` carries the scope into every promise and timer created inside it, so work that outlives the call would otherwise be counted as the call's. Two fork wrappers of `initUserTables` start such work: the `seen_avatars` backfill (`server/src/seen-avatars.ts:205-213`) and the `entity_cache` backfill (`server/src/entity-cache-backfill.ts:397-404`). Both are started through a `runAsSeparateCaller(fn)` helper (`AsyncLocalStorage.exit` and a new scope of their own). Test: `initUserTables` called over RPC with the server's own user id (any other argument is a no-op over RPC from task 0.1a, [13](13-access-control.md) §1.1, §4.4) replies when its own statements have settled, not after the backfills, and a backfill statement issued while the call's transaction is open waits for it rather than joining it.
- **Store reactions run outside the RPC's scope.** Work an RPC triggers indirectly, through Vue's scheduler or a timer, is not part of the RPC. The closed-scope rule covers what runs after the reply. A reaction that issues a statement before the method settles would still be counted as the method's; none does today, because the database and config facades do not change store state on the server. The tests in §3.2 include a watcher that writes on a config change, to keep it so.
- **The RPC dispatcher opens a scope for every target**, not only `db`: today's `db`, `config`, `webapi` (cookie writes), `update`, `usercache`, `entitycache` and `apikeys` (`server/src/rpc.ts:45-90`), and the targets the plan adds, `request` and `tempAutoAccept` ([13](13-access-control.md) §4.4.1). Today only the `database` facade's methods are scoped. Without this, a `config` write over RPC could not join the request record's transaction (§3.3). Settings travel as ordinary `config` writes; there is no `settings` target ([05](05-commit-gate.md) §8).

### 3.2 Transaction ownership

The gateway tracks which scope issued `BEGIN` and holds other callers' statements until `COMMIT` or `ROLLBACK`. Without this, an unrelated statement that arrives between two awaited statements of a transaction would run inside it. Both of the pacer's rules are carried over, with their tests: the owner's statements run, everyone else's wait; and an owner that stalls while others wait is rolled back (`TRANSACTION_STALL_MS`, 5 s, `server/src/shims/sqlite-pacer.ts:83`).

The stall rule changes meaning with a worker. Today a statement runs synchronously, so the owner is idle whenever the pacer looks. With a worker, an owner's statement can be in flight for longer than 5 s. So:

- an owner statement in flight counts as activity;
- silence is measured only between the worker's reply to one owner statement and the owner's next statement.

**`BEGIN` is sent alone.** The gateway keeps several statements in flight (§3.4), so a statement of another scope already posted to the worker when a `BEGIN` arrives would run inside the new transaction. The gateway therefore posts a `BEGIN` only when nothing else is in flight, and after it posts only the owner's statements until the worker's reply to a `COMMIT` or `ROLLBACK` reports the transaction closed. A transaction opened by a statement the gateway does not recognise as `BEGIN` is detected from the worker's reply (the connection reports a transaction open), and is then held to the same rule, as the pacer's "unknown owner" rule does today.

Test: a transaction whose second statement takes longer than `TRANSACTION_STALL_MS` while another caller waits is not rolled back; a transaction whose owner sends nothing for that long after a reply is. A statement of another scope that arrives while a `BEGIN` is waiting for the in-flight statements to finish runs after the transaction, not inside it.

### 3.3 Settled statements and one transaction per user write

Task 1.4. The gateway knows which statements a scope issued and can wait until they have all settled. Two callers use this:

- an RPC reply. Many facade methods drop their SQL promise ([01](01-problems.md) §7), so today the reply says "ok" whatever happened. The reply then reports the real outcome.
- device ingest, which acknowledges a line only when its rows are stored ([06](06-device-channel.md) §4).

For a `user` write over RPC, the gateway runs the method's statements in one transaction. Later phases add rows to the same transaction: the request record from task 2.7 ([03](03-guarantees.md) §5), and, for a `config` write that changes the stored value, the key's new version in the per-key version table (§7) from task 3.5 ([05](05-commit-gate.md) §8.4). A write and its record, or a value and its version, are then stored together or not at all.

Until the manifest exists (task 3.1, [05](05-commit-gate.md) §1), the gateway uses the provisional `user` allow-list of [appendix A](appendix-a-database-methods.md) §7.1: the `user` rows of appendix A §1, `initTables` and `initUserTables` included, and the rows marked "`event` from phase 4, `user` before". Every other method is not wrapped: a `read` needs no transaction, and the rest are not yet gated. Appendix A writes some groups as patterns (`add…ToLocalFavorites`); the list in code spells out the real method names, for example `addFriendToLocalFavorites` and `removeFriendFromLocalFavorites`, the only methods that pattern matches, and `addPrintToFavorites` and `removePrintFromFavorites` (`src/services/database/printFavorites.js`) under the general favourites pattern. A test over every method of the facade fails on one that is neither on the list nor in another class, so the test, not the pattern, is the authority. Two groups are never wrapped even when the list names them:

- **Maintenance methods** (`vacuum`, `optimize`, [appendix A](appendix-a-database-methods.md) §7). SQLite refuses `VACUUM` inside a transaction (`src/services/database/index.js:243-245`), and neither changes data a reply reports.
- **Methods wrapped by `feed-dedup`** (the five feed writers, `addFriendLogHistory` and `addNotificationToDatabase`), until task 3.6 removes it. `feed-dedup` hands one caller's in-memory result to another: a duplicate that arrives while the first write is in flight waits for it and returns its row (`server/src/feed-dedup.ts:257-297`). If the first write ran inside a transaction that later rolled back, the second caller would be told about a row that does not exist.

**Writes outside the transaction.** A write the gateway does not wrap cannot share a transaction with its request record. That covers the `feed-dedup` methods above until task 3.6, which clients still call over RPC in phase 2 (the desktop form's friend-log writes, [04](04-sync-channel.md) §7.3), and every write if SP7 fails and its fallback is chosen. For these, task 2.7 records the request in two steps, as for a request to VRChat ([03](03-guarantees.md) §5):

1. `pending`, in its own statement, before the method runs;
2. `done`, with the reply, after every statement the method issued has settled.

A repeat that finds `pending` while the run is still in progress waits for it (`running`). A repeat that finds `pending` with no run in progress means the server stopped in between: the client is told the outcome is unknown (`unknownOutcome`, `request.status` answers `interrupted`), and the write is not run again. Such a write is applied at most once or reported unknown, never silently twice. Scenarios S19 and S20 ("row exactly once") are asserted only for wrapped methods until 3.6 ([09](09-tests.md) §2).

Three upstream methods issue their own `BEGIN` and `COMMIT`: `replaceActivitySessionsV2` and `appendActivitySessionsV2` (`src/services/database/activityV2.js:251-284`) and `saveMutualGraphSnapshot` (`src/services/database/mutualGraph.js:35-107`, with a second `COMMIT` on an early exit at `:52`). The list is complete: a search of `vrcx/src`, `server/src` and `overlay/` for `BEGIN` and `SAVEPOINT` finds no other. The facade's own `begin` and `commit` (`src/services/database/index.js:235-241`) have no caller and are refused over RPC (appendix A §6).

Inside the outer transaction the gateway rewrites those methods' statements as a savepoint:

| Upstream issues | Gateway sends              |
| --------------- | -------------------------- |
| `BEGIN`         | `SAVEPOINT x`              |
| `COMMIT`        | `RELEASE x`                |
| `ROLLBACK`      | `ROLLBACK TO x; RELEASE x` |

`ROLLBACK TO` alone leaves the savepoint open, so it is always followed by `RELEASE`. The outer transaction starts with `BEGIN IMMEDIATE`, so it takes the write lock at once rather than failing with `SQLITE_BUSY` at its first write.

Some errors end the whole transaction, not just the statement: `SQLITE_FULL`, `SQLITE_IOERR`, `SQLITE_NOMEM` and, in some cases, `SQLITE_BUSY`. After one, upstream's `ROLLBACK` becomes `ROLLBACK TO x`, which fails with "no such savepoint". The gateway reports the original error's text to the caller, not the savepoint error, because `handleSQLiteError` and the caller's log should name the real cause. The outer transaction is then over, and the request record is not written.

**Messages after commit.** A write's messages to clients (a `row`, a `changed`, a `config`; [04](04-sync-channel.md) §3) must not leave before its transaction commits: the request record is inserted and the `COMMIT` sent after the method returns, and either can fail. The gateway therefore offers `afterCommit(fn)`. Inside a scope that owns an outer transaction, `fn` is queued on the transaction and run, in order, after the worker's reply to the `COMMIT`; on `ROLLBACK`, whatever caused it (an error, the request record's insert failing, a failed `COMMIT`, or the stall rule of §3.2), the queue is discarded. Outside a transaction `fn` runs once the statements the scope has issued so far have settled, which for an autocommitted statement means committed. A savepoint's `ROLLBACK TO` does not touch the queue; none of the three methods above publishes anything. Test: a gated write over RPC whose request-record insert fails, and one whose `COMMIT` fails, publish nothing and reply with the error; one that commits publishes only after the `COMMIT` reply.

Spike SP7 ([09](09-tests.md) §6) confirms all of this before it is relied on. Its pass criteria: the three methods run inside an outer transaction and commit with it; upstream's own `ROLLBACK` path undoes only its savepoint (`ROLLBACK TO` then `RELEASE`); an injected transaction-ending error is reported with its own text; and the outer `BEGIN IMMEDIATE` holds the write lock from the start. Until SP7 passes, task 1.4 ships settled statements and the provisional allow-list without the outer transaction. SP7 having passed, or its fallback having been chosen, is a precondition of task 2.7 ([10](10-delivery-plan.md) §2). The fallback is the two-step record above for every write.

### 3.4 Interactive priority

A burst of un-awaited writes, from a login loader or a backfill, can put hundreds of statements in the queue at once. With a plain first-in, first-out queue, a pipeline frame's write waits behind all of them.

So the gateway does not post everything to the worker at once. It keeps at most a few statements in flight (four to start with, set by measurement) and holds the rest itself. When it picks the next statement to send, it takes interactive work first: pipeline frame handlers, client RPCs and device ingest. Background work (the backfills started through `runAsSeparateCaller`, maintenance, start-up loaders) fills the remaining slots. Within one scope, order is kept. Across scopes, statements may interleave, which transaction ownership already allows today. An open transaction's owner always goes first.

**How the gateway knows a statement is interactive.** The lane is kept in an `AsyncLocalStorage` of its own, separate from the call scope of §3.1. Each facade call still gets its own scope, and so its own transaction ownership; if the lane were the scope, every frame's statements would share one owner. Work outside any lane is background. The lane is entered at three points:

- **Pipeline frames.** Nothing in the server marks them today. Upstream assigns its handler as `socket.onmessage` (`src/services/websocket.js:120`) on a socket built from the fork's `UserAgentWebSocket` wrapper (`installWebSocketUserAgentPolyfill`, `server/src/globals.ts:157-170`). The wrapper gains an `onmessage` accessor that runs the assigned handler inside the interactive lane; the frame hold of [06](06-device-channel.md) §5.7 uses the same wrapper. A contract test checks that the pipeline socket's handler runs in the lane and fails if no handler was seen, so an upstream move to `addEventListener` is caught at the next sync.
- **Client RPCs.** The RPC dispatcher enters the lane with the scope it opens for every target (§3.1).
- **Device ingest.** The ingest context ([06](06-device-channel.md) §4) enters it for each line.

A read lane, the read worker of §6, is the other way to get the same effect, and is the one used if measurement shows the priority order is not enough.

### 3.5 Timing

The gateway records queue depth, statements in flight, per-statement time and the longest single main-thread block per operation, for the acceptance measure (§9) and for health. The server has no health endpoint today: phase 1 only records the figures, in the log and the benchmark output, and task 2.8 creates `/api/health` and shows them there ([04](04-sync-channel.md) §9). Task 0.1b's mention of `/api/health` assumes the same endpoint.

## 4. Fork modules

Task 1.2. Server code that holds the connection directly today moves to the gateway: the cookie store (`cookies.ts`, attached in `webapi-init.ts:23`), the two public-API queries (`public-api-routes.ts:87`, `:92`) and the activity-cache reset at start-up (`activity-cache.ts:62`). Their calls become asynchronous, which changes their callers.

The cookie store needs one fix when it does. `save()` clears its dirty flag after the write (`server/src/cookies.ts:210-222`). While that write is synchronous, nothing can change the jar in between. Once it is awaited, a `Set-Cookie` that arrives during the write marks the jar dirty, and the flag is then cleared anyway, so that change is never persisted. The fix is a change counter: every change increments it, `save()` records the value it serialised, and after the write it clears the dirty state only if the counter has not moved since. A failed write leaves the jar dirty. Test: a cookie set while a save is in flight is in the database after the next save.

`user-cache`, `entity-cache`, `entity-cache-backfill`, `seen-avatars` and `discord-ids` already go through upstream's `sqliteService`, so they reach the worker through `window.SQLite` with no change; `api-keys` stores through `configRepository`. `db-backup.ts` and `db-import.ts` open their own connections to other files (the backup copy, an uploaded database) and stay as they are, under `server/src/db/`.

A lint rule allows `node:sqlite` imports in the fork's code only under `server/src/db/`. Tests are exempt: several build fixture databases with it directly (`server/test/helpers/memory-sqlite.ts`, `db-backup.test.ts`, `db-import.test.ts`, `desktop-mode.test.ts`, `http-import.test.ts`, and the shim's and pacer's own tests).

The manifest clamps the size argument of the large reads (`lookupFeedDatabase`, `lookupGameLogDatabase`). That bounds a reply whatever the number of workers.

## 5. Pragmas

Reviewed against SQLite's own documentation [41][42]:

- `synchronous=FULL`, set explicitly, with a test that reads it back (task 0.3, phase 0). The shim sets no sync level today (`server/src/shims/sqlite.ts:120-125`). It runs at `FULL` because that is the default of the SQLite build in Node 24.21.0 (checked locally), and a later Node could change it. `NORMAL` is faster, but under WAL it can lose the last commits in a power loss, and an acknowledged write must survive one ([03](03-guarantees.md) §3, path 8). The worker carries the setting over; with it, the cost of the sync is off the event loop.
- A `journal_size_limit` (task 1.3), proposed 64 MiB.
- Checkpoints (task 1.3). SQLite's automatic checkpoint (`wal_autocheckpoint`, 1,000 pages by default; the shim does not change it) already runs inside the worker after a commit that grows the WAL past that size, so the timers below matter mainly for a quiet server. `wal_checkpoint(PASSIVE)` on an interval, proposed every 5 minutes, which never waits for readers or writers. `wal_checkpoint(TRUNCATE)`, proposed once an hour, runs only when no transaction is open in the gateway, with the busy timeout lowered to 1 s for that statement, and is skipped if it would wait longer.
- The values are proposals, set in 1.3 and confirmed by the phase's benchmarks (§9). _Open question:_ the four values; recommended as proposed.
- No new `PRAGMA optimize` timer. Upstream's update loop already runs `database.optimize()` once a day (`src/stores/updateLoop.js:129-132`), and on the server that loop runs. It reaches the worker like any statement.

`vacuum` and `optimize` requested by a client are `maintenance` methods and run in the worker like any statement, so they no longer freeze the server. They are never wrapped in a transaction (§3.3): `VACUUM` cannot run inside one.

## 6. Read worker (optional)

Task 1.6. A second worker with a read-only connection runs whole `read` methods for client RPCs. The SQL, the row mapping and the JSON encoding all happen off the main thread, which forwards bytes. It loads upstream's data layer and nothing that writes.

It is built only if the measurement fails after the writer worker is in. The measurement is the one phase 1 is accepted on (§9): the longest single main-thread block per operation, under the read workload and the single-slow-read scenario S27 ([09](09-tests.md) §2).

The read workload is proposed as the client reads that return the most rows, each run against the large database of task 0.11c at its clamped size (§4): `lookupFeedDatabase`, `lookupGameLogDatabase`, `searchFeedDatabase`, `getFriendLogHistory`, and one page of a table view. [09](09-tests.md) §2.1 lists it with the other benchmarks. _Open question:_ the owner confirms the list before phase 1's benchmarks land, since they are first run against the pacer as the baseline. If client reads still push a pipeline frame's handler start past the threshold [10](10-delivery-plan.md) sets for phase 1, the read worker is built.

To return what the main thread would, the read worker needs:

- **The facade's variables.** `dbVars` holds `userId`, `userPrefix`, `maxTableSize` and `searchTableSize` (`src/services/database/index.js:22-27`), set by `setMaxTableSize`, `setSearchTableSize` and `initUserTables` (`:53`, `:57`, `:61`). The gateway mirrors every change to the read worker before the next read it sends.
- **The fork's methods.** The fork adds or wraps methods on the facade on the main thread: `getSeenAvatarsByOwner` (`server/src/seen-avatars.ts`) and the wrappers installed in `server/src/db.ts:79-85`. The read worker installs the read methods among them in the same way.
- **No writes from reads.** `getNotificationDeliveries` (added by the fork's patch `patches/notifications/game-log-notification-source.patch`, now `src/services/database/notifications.js:297`) issues `CREATE TABLE IF NOT EXISTS notification_delivery` before it reads (`:299-301`). The writer creates the table at start-up, so the read-only connection never has to.

Two connections to one WAL database need SQLite 3.51.3 or later [41]. _Not verified here:_ this version floor is from SQLite's WAL documentation as read on 8 December 2026. Node 24.21.0 bundles SQLite 3.53.4 (checked locally). The server checks `process.versions.sqlite` at start-up whether or not the read worker is built (§2).

## 7. Fork-owned tables

| Table                 | Holds                                                                                                                                                                                                                                                                                                    | Kept                                                                                              | Used by                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `rpc_request`         | request id, digest of target, method and arguments, state (`pending`, `done` or `refused`), HTTP status, ok or error, reply (absent when over 64 KiB or do-not-store), time                                                                                                                              | 24 hours; emptied in each start-up safety copy                                                    | [03](03-guarantees.md) §5, §5.1, §5.2; §3.3; task 2.7                              |
| `device`              | id, name, platform, last contact, stream id, last event number and `nextN`, the cursor second, the hashes processed in that second as a multiset (a count per hash), the replay context (location, the log file it came from, player list), whether a session is open and the MINOR that wrote that flag | while the device is known                                                                         | [06](06-device-channel.md) §2, §4, §5.1.1, §5.7; phase 4                           |
| `device_dead_letter`  | device id, stream, event number, the line as received, kind (`threw` or `storage`), error text, attempts, time                                                                                                                                                                                           | 30 days                                                                                           | [03](03-guarantees.md) §4.1, [06](06-device-channel.md) §4; phase 4                |
| `device_api_location` | the id and `created_at` of each game-log row the server stamped with its own clock, with a kind: `apiLocation` for a `gamelog_location` row the API path wrote outside ingest, `serverClose` for a "left" row of a session the server closed at its own time                                             | at least 24 hours; an `apiLocation` id also while any known device's cursor is older than its row | [06](06-device-channel.md) §2.1, §5.4, §5.8, [05](05-commit-gate.md) §3.1; phase 4 |
| `config_version`      | config key, version                                                                                                                                                                                                                                                                                      | while the key exists                                                                              | [05](05-commit-gate.md) §8.4; task 3.5                                             |
| `revoked_session`     | the `jti` of a revoked session token, and the token's expiry `exp`                                                                                                                                                                                                                                       | until `exp` has passed, then pruned                                                               | [13](13-access-control.md) §4.7; task 0.4                                          |

- **`rpc_request`** is written in the same transaction as the database or settings write it records, for a write the gateway wraps (§3.3). A write outside that transaction (the `feed-dedup` methods until task 3.6, or every write under SP7's fallback) is recorded `pending` before it runs and `done` after its statements settle, and a request to VRChat is recorded `pending` before it is sent and `done` after; a `pending` row with no run in progress answers "unknown" ([03](03-guarantees.md) §5, §5.1). Pruning after 24 hours means a missing row is not proof that nothing ran: `request.status` answers `expired`, not `none`, for an id the link has held 23 hours or more ([03](03-guarantees.md) §5.1). Emptying it in the safety copy (`server/src/db-backup.ts`) happens after the copy is taken and before it is compressed, so a restored backup cannot answer a repeat with a reply from before the restore ([03](03-guarantees.md) §5.2).
- **`config_version`** is raised in the same transaction as each `config` write that changes the stored value, so a key's value and its version never disagree after a crash. A write whose value equals the stored value stores nothing and leaves the version as it is; a raised but unpublished version would make every other client's next write of that key stale. From task 3.5 every config read reply carries `{value, version}` and the client's config shim records the version, so a client always has the `base` of a key it has read. The version also travels on `config` messages and the snapshot. A whole-value write must carry the version it was based on as `base`: one with no `base`, or with a `base` older than the stored version, is refused with `staleBase` ([03](03-guarantees.md) §5, [05](05-commit-gate.md) §8.4, [appendix B](appendix-b-schemas.md) §3.2).
- **`device`** is written after the rows of each `log` event have settled, so a stored cursor never runs ahead of the rows ([06](06-device-channel.md) §4).
- **`device_api_location`** is written beside the row it records: by the commit gate for an API-path world join ([05](05-commit-gate.md) §3.1), and by the close for a session closed at the server's time ([06](06-device-channel.md) §5.4). The unseen-device cursor and the rebuild skip the rows it lists ([06](06-device-channel.md) §2.1, §5.3). Pruning is not by age alone: an `apiLocation` id stays while any known device's cursor is older than its row, because that device's replay can still match it, and every id stays at least 24 hours, the reach of an unseen device's cursor ([06](06-device-channel.md) §5.8).
- **`revoked_session`** (task 0.4) replaces the in-memory set of revoked token ids (`server/src/http-auth.ts:73-74`), which a restart clears today. `destroySession` writes the row; the server reads the table into its in-memory set at start-up, so `validateSession` stays a set lookup; rows whose `exp` has passed are pruned, since an expired token is refused anyway ([13](13-access-control.md) §4.7). It lands in phase 0, before the worker, through `window.SQLite` like `seen-avatars`, so it moves to the worker with no change (§4).

The server creates these tables, as it creates `cookies` today (`server/src/cookies.ts:96`). They are additive: an older server ignores them, and a rollback keeps working ([10](10-delivery-plan.md) §5). They join the expected schema differences of AGENTS.md §6.3, beside `cookies`, `notification_delivery`, `public_user_cache` and `entity_cache`; [10](10-delivery-plan.md) records the change to that list.

## 8. What is deleted

Task 1.5: `server/src/shims/sqlite-pacer.ts`, `flushPacedSQLite` (`server/src/shims/sqlite.ts:233`) and its three call sites in `serve`, `pipeline` and `login` (`server/src/cli.ts:872`, `:580`, `:510`). `scopeDatabaseCalls` is not deleted with it: it moves to the gateway in task 1.1 (§3.1).

## 9. What stays on the main thread, and acceptance

The writer worker takes the SQL off the main thread. It does not take everything:

- structured-clone deserialisation of every reply's rows;
- upstream's per-row callbacks, which run on the main thread for every row a read returns (`src/services/sqlite.js:55-57`, `:60-63`);
- the RPC codec (`server/src/rpc-codec.ts`) and the JSON encoding of every reply to a client.

So with the writer worker alone, a large client read still costs main-thread time in proportion to its rows. "Heavy pages run off the main thread" is true only with the read worker (§6). The manifest's clamp on large reads (§4) bounds the worst case either way.

Phase 1 is accepted on two measures:

- **The longest single main-thread block per operation**, recorded by the gateway (§3.5) for each kind of work: a pipeline frame, an RPC, an ingest line, a backfill batch. "Delaying a pipeline frame" means delaying the start of its handler.
- **The single-slow-read scenario** S27 ([09](09-tests.md) §2): one 2 s statement runs in the writer while pipeline frames and client reads arrive, and the longest block stays under the threshold.

The thresholds are those of [10](10-delivery-plan.md) §2: the longest single block stays under 50 ms per operation, and a pipeline frame's handler starts within 100 ms of the frame's arrival. These figures live only in the non-gating benchmark job ([09](09-tests.md) §2.1); the shared CI runners' timing varies too much to gate on them. In CI, S27 and S13 assert generous limits that catch a blocked loop (a frame handler that waits for the 2 s statement) and nothing finer. S13 passes today, because the pacer slices a run of statements, and it stays as a guard. The read-worker trigger (§6) uses the benchmark job's figures.

## 10. Other connections to the file

The writer worker is the long-running server's only read-write connection. Other processes open the same file read-write while `serve` runs, and the plan keeps them:

- `setup-totp`, `logout`, `whoami` and `update-web-bundle` open the database read-write and do not check the lock (`server/src/cli.ts`, each `openDatabase` call without `readOnly`).
- `migrate`, `reset-activity-cache` and `dedupe-group-changes` refuse while the lock is held, unless `--force` is given; with it, they write beside the server.
- `login` also opens the database read-write without taking the lock (`server/src/cli.ts:505`; the long-running commands that take it are `pipeline` and `serve`, `:550` and `:670`). It moves to the worker and gateway in task 1.2, like `serve` and `pipeline`, but still does not take the lock. Whether it should take the lock, or refuse while `serve` runs, is open decision D13 ([10](10-delivery-plan.md) §8).
- `query` and `tables` open it read-only.

The short commands keep a direct in-process connection: a worker would only add start-up time to a command that runs a handful of statements. They rely on SQLite's own locking and `busy_timeout=5000`, as today. This is why the SQLite version check (§2) is unconditional: two connections to one WAL file exist whenever one of these runs beside `serve`.

Sources cited as [n] are listed in [08](08-structure-and-tooling.md) §8.
