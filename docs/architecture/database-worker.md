# The database worker

How the server runs SQLite off its event loop, and the rules that keep statements from different pieces of work apart: the writer worker, the gateway in front of it, call scopes and lanes, transaction ownership, one transaction per user write, the fence, maintenance, shutdown, and the tables the fork adds to `VRCX.sqlite3`. [README.md](README.md) has the overview; AGENTS.md §3.3 has the summary this expands.

## Why a worker

`node:sqlite` is synchronous and Node has no asynchronous API for it, so a statement on the main thread holds the thread that also serves the pipeline, the timers and every client. On the main thread, one slow statement (a large read, a `VACUUM`, a checkpoint) would delay everything behind it. A `worker_threads` worker is the way to get the SQL off the loop with the driver Node ships.

The long-running commands (`serve`, `pipeline`) and `login` open the database on the writer worker. Upstream's data layer is unchanged: `src/services/sqlite.js`, the only caller of `window.SQLite`, already awaits every call, so `window.SQLite` can be a gateway whose methods return promises.

```
upstream data layer ─┐
fork modules ────────┼─> window.SQLite = Gateway ──(one message per statement)──> writer worker ──> VRCX.sqlite3
                     │     (main thread: order,                                   (the server's one
                     │      transactions, timing)                                  read-write connection)
lock heartbeat worker ──(fence flag, shared memory)──────────────────────────────────^
```

The decision to build it first, before the channels that rely on it: [0006](../decisions/0006-database-worker-first.md).

## The parts

All under `server/src/db/`. Only this folder opens a SQLite connection: `oxlint.config.mts` refuses `node:sqlite` (and `process.getBuiltinModule('sqlite')`) everywhere else in fork code except tests.

| File                                          | What it is                                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `driver.ts`                                   | The `node:sqlite` calls behind the `window.SQLite` contract, shared by both connection kinds: parameter coercion, the pragmas, how each of the four methods runs a statement and shapes its result. Imports only `node:sqlite`. |
| `connection.ts`                               | `SQLiteShim`, the direct in-process connection (statements run synchronously where they are made), and `fenceSQLite`.                                                                                                           |
| `writer-worker.ts`, `writer.ts`               | The worker's entry, and what it does with each request (`writer.ts` has no thread of its own, so it is tested in-process).                                                                                                      |
| `writer-client.ts`                            | Starts the worker and talks to it; coerces arguments on the main thread before posting.                                                                                                                                         |
| `worker-protocol.ts`                          | The messages between the two.                                                                                                                                                                                                   |
| `statement-cache.ts`                          | The worker's prepared-statement cache.                                                                                                                                                                                          |
| `gateway.ts`                                  | The main-thread half: what `window.SQLite` points at on the worker.                                                                                                                                                             |
| `scopes.ts`                                   | Call scopes and lanes (`AsyncLocalStorage`).                                                                                                                                                                                    |
| `savepoint.ts`                                | Upstream's `BEGIN`/`COMMIT`/`ROLLBACK` rewritten as a savepoint.                                                                                                                                                                |
| `fence.ts`                                    | The fence flag in shared memory.                                                                                                                                                                                                |
| `gateway-stats.ts`                            | Queue figures and event-loop blocks, for health and the benchmarks.                                                                                                                                                             |
| `maintenance.ts`                              | Write-ahead log checkpoints on timers.                                                                                                                                                                                          |
| `database.ts`                                 | `openDatabase`, `migrate`, `shutdownDatabase`, `settleWrites`, `closeAfterFailedStart`, `quietShutdownErrors`.                                                                                                                  |
| `user-writes.ts`                              | Which client `db` calls run in one transaction of their own.                                                                                                                                                                    |
| `rpc-request.ts`, `config-versions.ts`        | Two fork tables written inside those transactions (below).                                                                                                                                                                      |
| `backup.ts`, `import.ts`, `sqlite-version.ts` | The start-up safety copy, the database import, and the SQLite version floor.                                                                                                                                                    |

The write lock is outside the folder: `server/src/lock.ts` and `server/src/lock-heartbeat-worker.ts`.

## Which command uses what

`server/src/cli.ts` decides, per command:

| Command                                                       | Connection                            | `<database>.lock`                                                                                       |
| ------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `serve`                                                       | writer worker, with checkpoint timers | taken before the safety copy, the import and the worker open the file; held until the worker has closed |
| `pipeline`                                                    | writer worker                         | taken before the worker opens the file; held until it has closed                                        |
| `login`                                                       | writer worker                         | **not taken**: a login beside a running `serve` is allowed                                              |
| `migrate`, `reset-activity-cache`, `dedupe-group-changes`     | direct                                | not taken; refuse while another process holds it, unless `--force`                                      |
| `import`                                                      | none (file swap)                      | taken for the swap when nobody holds it; otherwise the import is staged for the next `serve`            |
| `info`, `whoami`, `logout`, `setup-totp`, `update-web-bundle` | direct, read-write                    | not checked                                                                                             |
| `query`, `tables`                                             | direct, read-only                     | not checked                                                                                             |
| `check-update`                                                | none                                  | none                                                                                                    |

Every command but `check-update` first checks that the SQLite bundled with Node is 3.51.3 or later (`sqlite-version.ts`) and refuses to start otherwise: older releases can corrupt a WAL database when two connections write and checkpoint at once, and a short command beside a running `serve` is always a second connection to the file.

Short commands keep a direct connection because a worker would only add start-up time to a handful of statements. They rely on SQLite's own locking and `busy_timeout=5000`. Note that every writable open, direct or not, installs the commit gate and creates the fork tables `openDatabase` owns (`config_version`, the device tables, `discord_ids`), so even `info` may issue `CREATE TABLE IF NOT EXISTS`. `migrate`, `reset-activity-cache` and `dedupe-group-changes` open the database before they check the lock, so those statements reach a database a running `serve` holds even when the command then refuses.

`login` uses the worker so that it runs upstream's sign-in exactly as `serve` does, but writes beside a running server under SQLite's locking alone. Before closing it calls `settleWrites`, which waits until the gateway has been idle for 100 ms (at most 5 s): upstream saves the credentials after a read it does not await, and closing stops accepting statements at once.

## The writer worker

One worker owns the long-running server's read-write connection (`startWriterWorker` in `writer-client.ts`). It starts with no loader hooks (`execArgv: []`), so it imports only fork modules that need none, and nothing from upstream.

- **Contract.** Rows are positional arrays, unknown named parameters are ignored, and the driver's error text, `code` and `errcode` pass through unchanged, because upstream's `handleSQLiteError` matches on the text. `driver.ts` is shared with the direct shim so the two cannot drift; `server/test/sqlite-shim.test.ts` and `server/test/db/writer-worker.test.ts` hold both to it.
- **Order.** The worker answers requests one at a time, in the order they arrive. The gateway decides that order.
- **Arguments** are coerced on the main thread (`normaliseArgs`), at the moment the statement is submitted, so a bad bind fails at once, a `Map` or `Date` never crosses the thread boundary, and a caller that changes its arguments (or reuses a binary buffer) afterwards changes nothing.
- **Every reply carries `inTransaction`**, the connection's state after the request. It is how the gateway learns that a transaction opened or closed, whatever statement did it.
- **Request kinds** (`worker-protocol.ts`): `statement` (one of the four contract methods), `exec` (SQL the server runs for itself: a rollback, a pragma), `checkpoint` (with an optional shorter busy timeout, restored afterwards) and `close`. A statement may carry `inTransactionOnly`: the worker refuses it with code `VRCX_TRANSACTION_ENDED` if no transaction is open, so a statement of a call whose transaction an error has ended, already posted, is never committed on its own.
- **Prepared statements** are cached by SQL text in a least-recently-used cache of 256 (`statement-cache.ts`), only for statements with parameters. Upstream inlines values into the SQL text in places (`saveMutualGraphSnapshot`, `addFriendLogHistoryArray`), so caching parameterless text would only churn. The direct shim caches nothing.
- **Worker death.** If the worker exits or errors when not asked to close, every pending request is rejected, the gateway refuses everything from then on ("The database writer is gone"), and `serve` and `pipeline` shut down and exit with code 1 (`writerExitSignal` in `cli.ts`). The worker is never restarted in the same process: a new one could resume in the middle of a transaction. A supervisor restarts the process.

## The gateway

`Gateway` (`gateway.ts`) holds statements itself and keeps at most `MAX_IN_FLIGHT` (4) posted to the worker. Its header comment is the reference for the rules; this section explains them.

### Call scopes

Ownership and settled statements both need to know which statements belong to which piece of work. That is a call scope (`scopes.ts`), an `AsyncLocalStorage` store:

- **Every method of the `database` facade** gets a scope of its own (`scopeDatabaseCalls`, installed outermost in `openDatabase`, so the fork's wrappers run inside the call). A facade call made inside another shares its scope. `begin` and `commit` run with no scope; upstream never calls them and a client may not.
- **A scope closes when its call settles.** A statement that still carries a closed scope (from a timer or a promise the call left behind) is a separate caller: it owns nothing and nothing waits for it.
- **Work that must not count as the caller's** leaves the scope through `runAsSeparateCaller`: the `seen_avatars` and `entity_cache` backfills that `initUserTables` starts, the checkpoints, device-table pruning, cookie saves, the per-response cache records (`public_user_cache`, `entity_cache`, `discord_ids`, from `server/src/shims/webapi.ts`), and the server's application of a client's REST answer (`server/src/ingest/rest-observer.ts`).
- **Each RPC call** runs in a scope of its own (`settle` in `server/src/rpc.ts`), whatever its target. **Each device line** runs in one too (`runInDevice` in `server/src/ingest/device-ingest.ts`).

A scope tracks the statements issued while it is open that have not settled, and the first to fail in issue order (`Scope.track`, `settled`). A statement leaves the set when it settles, so a long-lived scope (a backfill's batch loop) does not grow.

### Lanes and priority

A burst of un-awaited writes from a login loader or a backfill can put hundreds of statements in the queue at once. The gateway therefore picks what to post next by lane: interactive work first, then background. The lane is kept in a second `AsyncLocalStorage` store, separate from the call scope: if every pipeline frame shared one scope, frames would own each other's transactions.

Interactive work is:

- **pipeline frames**: the `UserAgentWebSocket` wrapper in `server/src/globals.ts` runs the handler upstream assigns to `onmessage` inside `runInLane('interactive')` (`server/test/globals.test.ts`);
- **client RPC calls** (`settle` opens `new Scope('interactive')`);
- **device lines**, and the server's application of a client's REST answer.

Everything else is background: upstream's update loop, the backfills, checkpoints, pruning, start-up work. Within one scope statements keep their order (`#byPriority` never takes a scope's later statement ahead of its earlier one); across scopes they may interleave. Background work can wait long behind a stream of interactive work; `oldestBackgroundWaitMs` in the figures shows how long.

### Transaction ownership

A transaction belongs to the scope that issued its `BEGIN`. Without that, an unrelated statement arriving between two awaited statements of a transaction would run inside it.

- **A `BEGIN` is posted alone**: only when nothing is in flight, and nothing overtakes it while it waits. A statement of another scope posted just before it would otherwise run inside the new transaction. This applies to the owner's own next `BEGIN` too, since its `COMMIT` may still be in flight.
- **While a transaction is open, only its owner's statements are posted.** Everyone else's, another caller's `BEGIN` included, wait until a reply reports the transaction closed. Lanes do not apply meanwhile.
- **Unknown owner.** A transaction opened by something other than `BEGIN`, or by a `BEGIN` with no scope, has no known owner. It is noticed from the reply, and statements from any caller run inside it, as they always have.
- **Stalls.** If others are waiting and the owner sends nothing for `TRANSACTION_STALL_MS` (5 s) after the worker answered its last statement, the gateway rolls the transaction back and logs it. The owner's later statements fail ("…it stalled while other statements waited"), its `ROLLBACK` is a no-op, so its `COMMIT` fails and the method reports the error. An owner statement still running counts as activity: with a worker one statement can legitimately take longer than the limit.

Tests: `server/test/db/gateway.test.ts`.

### Settled statements: what an RPC reply waits for

Many facade methods drop their SQL promise, so the method can resolve before its writes have run. For the `db`, `config` and `tempAutoAccept` targets, and `config.snapshot`, `settle` in `server/src/rpc.ts` closes the call's scope when the method resolves and then waits for every statement the scope issued: a failed one, even one the method never awaited, makes the reply an error with the driver's text. The other targets (`webapi`, `update`, `usercache`, `entitycache`, `apikeys`, `request`) also get a scope, but their statements are side effects (a cookie save, a cache row) that must not change or delay their answer, so their replies do not wait. Device ingest uses the same mechanism to store a line's position only after its rows have settled ([device-channel.md](device-channel.md)).

Tests: `server/test/db/settled.test.ts`.

### One transaction per user write

A client's write runs in one transaction of its own, so it is stored whole or not at all, together with the rows recorded beside it:

- **Database writes.** `isWrappedUserWrite` (`user-writes.ts`): every method the database manifest (`shared/protocol/db-manifest.ts`) classes `user`. `vacuum` and `optimize` are `maintenance`, never wrapped (SQLite refuses `VACUUM` inside a transaction), and none of the methods `server/src/feed-dedup.ts` wraps is `user` (it hands one caller's in-flight write to another, who would be told of a row a rolled-back transaction never stored); `NEVER_WRAPPED` keeps all of these out should one be reclassed. The request record (`rpc_request`) joins the transaction through `beforeCommit`.
- **Config writes.** A client's config write runs with its `staleBase` check, the new value, the key's raised version (`config_version`) and its request record in one transaction (`server/src/rpc.ts`, `server/src/db/config-versions.ts`). On the worker, a config write from the server's own stores that changes a stored value opens a transaction of its own for the value and version; one that changes nothing opens none.

Writes the gateway does not wrap, and requests to VRChat other than `GET`, are recorded in two steps instead (`pending`, then `done`); a repeat that finds `pending` with nothing running is told the outcome is unknown. [sync-channel.md](sync-channel.md) describes the request record.

`Gateway.runInTransaction(scope, fn, { beforeCommit })` opens a `BEGIN IMMEDIATE`, so the write lock is taken at once and `SQLITE_BUSY` can only happen there, before anything has run. It commits once `fn` has resolved and every statement the scope issued has settled without error, and rolls back otherwise. The scope owns the transaction like any other, the stall rule included. Once the call has failed, its scope's later statements are refused, so a method still running in a `Promise.all` cannot write outside any transaction. A direct connection runs these calls as they are: only the gateway can keep other callers out.

**Upstream's own transactions become a savepoint.** `replaceActivitySessionsV2`, `appendActivitySessionsV2` and `saveMutualGraphSnapshot` issue their own `BEGIN`/`COMMIT`/`ROLLBACK`. Inside the outer transaction the gateway sends `SAVEPOINT x` for `BEGIN`, `RELEASE x` for `COMMIT` (or `END`), and `ROLLBACK TO x` then `RELEASE x` for `ROLLBACK` (`savepoint.ts`; only exact statements match). Three rules keep the caller's error its own:

1. **One savepoint at a time.** A `BEGIN` while the call has a savepoint open fails with SQLite's own "cannot start a transaction within a transaction", as it would without the outer transaction; the savepoint is claimed before `SAVEPOINT` is sent. Otherwise two such methods run concurrently in one call would share the savepoint stack and one's `COMMIT` would release the other's savepoint.
2. **Never end the outer transaction for upstream.** A `COMMIT` or `ROLLBACK` with no savepoint open fails with SQLite's "no transaction is active" text.
3. **An error that ends the transaction** (`SQLITE_FULL`, `IOERR`, `NOMEM`, a trigger's `RAISE(ROLLBACK)`): upstream's `ROLLBACK` then sends nothing and resolves, so upstream rethrows the real error rather than "no such savepoint"; the call's later statements fail with that error's text. If `ROLLBACK TO` itself fails, the call reports the error that led to it.

Rationale and the test that showed upstream's transactions behave the same as savepoints: [0015](../decisions/0015-upstream-transactions-as-savepoints.md). Tests: `server/test/db/upstream-transactions-as-savepoints.test.ts`, `server/test/db/user-write-transaction.test.ts`.

### After commit

A write's messages to clients must not leave before its transaction commits. `Gateway.afterCommit(fn)`: inside a call's own transaction, `fn` is queued and run, in order, after the reply to its `COMMIT`, and dropped on any rollback (an error, a failed `beforeCommit` or `COMMIT`, the stall rule). A savepoint's `ROLLBACK TO` leaves it queued, since the call goes on. Outside one, `fn` runs once the statements the scope has issued so far have settled, and is dropped if one failed; with no call scope at all it runs at once. A callback that throws is logged, never the caller's failure: what it announces is already stored. The commit gate and the config versions publish through it ([commit-gate.md](commit-gate.md)).

## The fence and the write lock

`serve` and `pipeline` hold `<database>.lock` (`lock.ts`): an exclusive-create lock file with the holder's pid, PID-namespace identity and a token, refreshed every 10 s (`HEARTBEAT_MS`) and judged stale after 60 s (`STALE_AFTER_MS`). The lock is taken before the writer opens the file, and released only after the writer has closed or been terminated, so no other `serve` or `pipeline` can open the file while this one may still write to it. `waitForForeignLock` waits out a lock from another PID namespace that may be a dead container's leftover.

If another process takes the lock over (this one was paused for over a minute), this one must stop writing at once, including what it already has queued. A fence sent to the writer as a message would queue behind the statements already posted, so the fence is one flag in a `SharedArrayBuffer` (`fence.ts`):

- The heartbeat runs on its own thread (`lock-heartbeat-worker.ts`), so synchronous work on the main thread cannot make a live holder look dead. When it finds the lock lost it sets the flag itself (`Atomics.store`), before telling the main thread.
- The writer reads the flag before every request. Once it is set, every statement fails with "This process lost the database write lock to another one; it no longer writes", and an open transaction is rolled back rather than ever committed. On `close` with the flag set it rolls back too.
- The main thread then fences the direct shim as well (`fenceSQLite`), the gateway's drain fails everything held at once, and the process shuts down and exits with code 1.

Limits: a statement already running when the flag is set finishes, and commits if it runs outside a transaction; the loss is noticed only at the next beat, up to 10 s after it happened. If the heartbeat thread cannot start, fails or exits, the lock is refreshed from the main thread instead, and the fence then waits for the main thread's event loop; that fallback is logged at `warn`.

Tests: `server/test/lock.test.ts`, `server/test/db/writer-worker.test.ts`, `server/test/db/shutdown.test.ts`.

## Pragmas and maintenance

Every connection opens with `locking_mode=NORMAL`, `busy_timeout=5000`, `journal_mode=WAL` (writable only) and `synchronous=FULL` (`openConnection` in `driver.ts`). `FULL` is the default of the SQLite Node bundles, but it is set explicitly: under WAL, `NORMAL` can lose the last commits in a power loss, and an acknowledged write must survive one (`server/test/sqlite-shim.test.ts` reads it back). The writer adds `journal_size_limit` of 64 MiB, so the log file does not stay at its largest size since the last restart.

SQLite's own `wal_autocheckpoint` (SQLite's default of 1,000 pages; the fork does not set it) runs inside the writer after a commit that grows the log past it. For a quiet server, `serve` also checkpoints on timers (`maintenance.ts`):

| Checkpoint | Every     | Rules                                                                                                                                                      |
| ---------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASSIVE`  | 5 minutes | never waits for other connections                                                                                                                          |
| `TRUNCATE` | hour      | skipped while a transaction is open; waits at most 1 s for other connections (instead of 5 s); a busy result or "database is locked" means "not this time" |

Both run in the background lane as separate callers, under the gateway's rules, one at a time; they stop when the gateway stops accepting.

There is no `PRAGMA optimize` timer of the fork's: upstream's update loop runs `database.optimize()` daily, and on the server it reaches the worker like any statement. A client's `vacuum` or `optimize` is a `maintenance` method and runs in the worker too, so it does not freeze the server; neither is ever wrapped in a transaction.

## Shutdown

`serve` stops in this order (`cli.ts`; `pipeline` does the same with fewer producers):

1. Close the HTTP listeners, say goodbye to sync sockets, and force what is still open after 2 s.
2. Stop what writes on its own: the pipeline socket, the session supervisor and restore retries, device pruning and ingest, the temporary auto-accept list and the notice publisher. Upstream's update loop has no stop.
3. `quietShutdownErrors()` wraps `console.error` to drop a call whose only argument is a `ShutdownError`: the update loop's `catch` logs each refused tick, and those lines would hide a real failure at the end of the log.
4. `shutdownDatabase`: stop the checkpoint timers and the commit gate, then `Gateway.close()`. That stops accepting (new statements fail with `ShutdownError`, except the open transaction's owner's, so a transaction under way can finish), then drains for at most 5 s (`DRAIN_DEADLINE_MS`), waiting also for an open transaction to close. Past the deadline, what is held fails and an open transaction is rolled back. If the lock was lost, nothing waits.
5. Close the worker; terminate it if it does not confirm within 2 s (`CLOSE_DEADLINE_MS`).
6. Release the lock.

A start-up that fails after the database opened goes through `closeAfterFailedStart`: what is queued is written and the worker closed before the lock is released.

A `SIGKILL` during a long statement (Docker sends one 10 s after `SIGTERM` by default; nothing in the repository changes it) is covered by SQLite's own recovery: a `VACUUM` is one transaction and an interrupted checkpoint leaves the log to be replayed. The lock file is left behind and taken over by the stale-lock rules: at once when the pid check can tell the old process is gone, otherwise after 60 s.

Tests: `server/test/db/shutdown.test.ts`, `server/test/db/worker-mode.test.ts`, `server/test/backfill-shutdown.test.ts`.

## Fork-owned tables

The server creates these itself, as `WebApi.cs` created `cookies`: upstream's migrations know nothing of them, and an older server ignores them. All are `CREATE TABLE IF NOT EXISTS`, run when their owner first needs them: `config_version`, the device tables and `discord_ids` at every writable open (`openDatabase`); `seen_avatars`, `seen_avatars_meta` and `entity_cache_meta` at sign-in (`initUserTables` and the backfills it starts); `entity_cache` and `public_user_cache` on first use; `rpc_request` and `revoked_session` when `serve` builds its HTTP server; `cookies` when the WebApi shim starts.

| Table                                                 | Created by                                                 | Holds                                                                                                                                                                                                                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cookies`                                             | `server/src/cookies.ts`                                    | the VRChat cookie jar in `WebApi.cs`'s format (AGENTS.md §3.6)                                                                                                                                                                                         |
| `rpc_request`                                         | `server/src/db/rpc-request.ts` (at `RpcReliability.start`) | the request record: id, digest, state (`pending`, `done`, `refused`), status, reply. Pruned after 24 hours, at start and hourly; emptied in each start-up safety copy so a restored backup cannot answer a repeat with a reply from before the restore |
| `config_version`                                      | `server/src/db/config-versions.ts`                         | a version per config key, raised in the same transaction as each write that changes the stored value, a removal included; a removed key keeps its row                                                                                                  |
| `revoked_session`                                     | `server/src/http-auth.ts`                                  | revoked session token ids and their expiry, loaded into memory at start, expired rows pruned then; carried over by a database import                                                                                                                   |
| `device`, `device_dead_letter`, `device_api_location` | `server/src/device/tables.ts`                              | the device channel's state, dead letters and server-stamped game-log rows; pruned hourly ([device-channel.md](device-channel.md))                                                                                                                      |
| `seen_avatars`, `seen_avatars_meta`                   | `server/src/seen-avatars.ts`                               | avatars seen per owner, and the backfill cursor                                                                                                                                                                                                        |
| `entity_cache`, `entity_cache_meta`                   | `server/src/entity-cache.ts`, `entity-cache-backfill.ts`   | the last copy of each world, avatar and group, and the backfill cursor                                                                                                                                                                                 |
| `public_user_cache`                                   | `server/src/user-cache.ts`                                 | users the server has fetched                                                                                                                                                                                                                           |
| `discord_ids`                                         | `server/src/discord-ids.ts`                                | Discord ids by VRChat user                                                                                                                                                                                                                             |

`notification_delivery` is created by upstream code the fork patches (`patches/notifications/game-log-notification-source.patch`), not by the server.

A new fork table goes beside these: create it from the module that owns it through `handle.sql` (never a connection of its own), and add it to the expected schema differences in AGENTS.md §6.3.

## What stays on the main thread

The worker takes the SQL off the main thread, not everything: the structured-clone copy of each reply's rows, upstream's per-row callbacks in `src/services/sqlite.js`, and the RPC codec and JSON encoding of each reply to a client all still run there. A large client read therefore still costs main-thread time in proportion to its rows. The row limits a client can ask for are clamped to what upstream's settings allow (`limitDbArguments` in `server/src/http/rpc-db-policy.ts`), which bounds the worst case. There is no second, read-only worker to run whole reads off the thread.

## Figures

`GatewayStats` records, per lane, statements answered, run time (posted to reply), the longest wait before posting, and the longest event-loop block in a second in which the lane had a statement answered (`monitorEventLoopDelay`), plus queue depth, statements in flight and the oldest background wait. `/api/health` reports them (`server/src/http/health.ts`), `serve` logs them once a minute, and the gateway logs them at `debug` once a minute. The benchmarks in `server/test/benchmarks/` (`event-loop-blocks.bench.ts`, `frame-delay.bench.ts`) read them; they do not gate CI. Scenarios S13 (2,000 statements in one turn) and S27 (one 2 s statement while frames and client reads arrive) in `server/test/scenarios/database.integration.test.ts` assert generous limits that catch a blocked loop ([testing.md](testing.md)).

## Changing it

| To change                                       | Edit                                       | Guarded by                                                                             |
| ----------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------- |
| The `window.SQLite` contract, pragmas, coercion | `driver.ts`                                | `server/test/sqlite-shim.test.ts`, `server/test/db/writer-worker.test.ts`              |
| Ordering, ownership, stalls, priority           | `gateway.ts`, `scopes.ts`                  | `server/test/db/gateway.test.ts`, `scopes.test.ts`, `settled.test.ts`                  |
| Which client writes get one transaction         | `user-writes.ts` (from the manifest)       | `server/test/db/user-write-transaction.test.ts`, `server/test/rpc-reliability.test.ts` |
| The savepoint rewrite                           | `savepoint.ts`, `Gateway.runInTransaction` | `server/test/db/upstream-transactions-as-savepoints.test.ts`                           |
| Checkpoints                                     | `maintenance.ts`                           | `server/test/db/maintenance.test.ts`                                                   |
| Shutdown order                                  | `cli.ts`, `database.ts`, `Gateway.close`   | `server/test/db/shutdown.test.ts`                                                      |
| The fence or the lock                           | `fence.ts`, `lock.ts`                      | `server/test/lock.test.ts`                                                             |
| The SQLite floor                                | `sqlite-version.ts`                        | `server/test/db/sqlite-version.test.ts`                                                |

An upstream sync that adds a fourth method with its own `BEGIN` needs no change here (the rewrite applies to any), but check that it does not call another such method, which rule 1 would refuse.
