# Phase 1 implementation plan: database worker

Part of the [single-owner sync spec](../README.md). The spec says what and why; this plan says how, one pull request at a time.

**Scope.** Move SQLite off the server's event loop. One `worker_threads` worker owns the long-running server's read-write connection. A main-thread gateway behind `window.SQLite` keeps transaction ownership, a priority order and timing, and knows when every statement of a piece of work has settled, so an RPC reply reports the real outcome. The pacer is deleted at the end. No wire format changes, no upstream file changes, no new fork table. Design: [07](../07-database-worker.md); tests: [09](../09-tests.md) §2, §2.1, §2.2, §6 (SP7).

**Spec tasks covered** ([10](../10-delivery-plan.md) §2, phase 1): 1.1, 1.2, 1.3, 1.4, 1.5, 1.6 (conditional on D3), and spike SP7.

**Prerequisites** (other plans; all must be merged before P1-03 starts, and the ones marked must be merged before P1-01):

- phase-0a: 0.3 (`synchronous=FULL` in `server/src/shims/sqlite.ts`; **before P1-01**, which moves that file), 0.1a and 0.1c (0.1a adds the RPC type checks to `server/src/rpc-db-policy.ts` and the table-prefix rule beside the bound-parameters patch, and 0.1c rewrites `server/src/rpc.ts`, which P1-07 edits), 0.4 (`revoked_session` written through `window.SQLite`, [07](../07-database-worker.md) §7).
- phase-0b: 0.5 (coverage measures `.ts`; **before P1-01**, which adds the `db/` floor), 0.7 (lint rules, `no-restricted-imports`), 0.10 (dependency-cruiser allowed-importer list, which P1-01 shrinks), 0.11a and 0.11c (server harness, scenario files, large-database generator, benchmark job; needed by P1-02, P1-05 and P1-11), 0.15 (`docs/decisions/`, the MADR folder P1-08 and P1-11 write into).

**Release kind.** Every PR here that touches `server/src/**` is a MINOR by `classifyFile` (`server/scripts/release-plan.ts`); test-only, benchmark-only and docs-only PRs (P1-02, P1-08, P1-11) produce no release. The phase is meant to ship as **one MINOR**: leave the `release/next` PR open while P1-01 to P1-10 merge, and merge it once P1-10 is in (or earlier, at any merge point, if another fix must ship; `main` stays releasable after every PR). Rollback is a redeploy of the previous image: phase 1 adds no table and changes no row format ([10](../10-delivery-plan.md) §5).

**Patches and overlay.** None. Phase 0's `patches/security/parameterise-user-queries.patch` (0.1a) is already in the queue when this phase starts; phase 1 neither adds a patch nor changes that one. Every change is in fork paths (`server/`, `scripts/`, `oxlint.config.mts`, docs). No upstream call site changes (invariant 1); `src/services/sqlite.js` stays the only `window.SQLite` caller and its contract is unchanged (invariant 4).

## Pull requests

### P1-01 Database modules into `server/src/db/`, SQLite version floor, `node:sqlite` import rule

Spec: groundwork of 1.1 ([08](../08-structure-and-tooling.md) §1: `db/` "is the only folder that opens a connection"), the import rule of 1.2 ([07](../07-database-worker.md) §4), the version check of [07](../07-database-worker.md) §2. Depends on: 0.3, 0.5, 0.7, 0.10.

**Changes**

Commit 1, a move with no other change ([08](../08-structure-and-tooling.md) §1):

- `server/src/db.ts` → `server/src/db/database.ts` (`openDatabase`, `migrate`, `readTargetDatabaseVersion`, `DatabaseHandle`).
- `server/src/shims/sqlite.ts` → `server/src/db/connection.ts` (`SQLiteShim`, `sqliteShim`, `fenceSQLite`, `resetSQLiteFence`, `installSQLiteGlobal`, `flushPacedSQLite`).
- `server/src/shims/sqlite-pacer.ts` → `server/src/db/sqlite-pacer.ts` (deleted in P1-10; moved now so `connection.ts` keeps a sibling import).
- `server/src/db-backup.ts` → `server/src/db/backup.ts`; `server/src/db-import.ts` → `server/src/db/import.ts`.
- Rewrite the imports and `import('./db.ts').DatabaseHandle` type references in `activity-cache.ts`, `api-keys.ts`, `cli.ts`, `cookies.ts`, `globals.ts`, `http-auth.ts`, `http-server.ts`, `lock.ts` (comment), `public-api-routes.ts`, `public-api.ts`, `rpc.ts`, `session.ts`, `webapi-init.ts`, and the tests that import them (`activity-cache`, `api-keys`, `config-sync`, `cookies`, `db-backup`, `db-import`, `db`, `entity-cache-backfill`, `feed-dedup`, `http-auth`, `http-import`, `http-server`, `notification-delivery`, `oidc`, `rpc-seam-contract`, `rpc`, `seen-avatars`, `session`, `sqlite-pacer`, `sqlite-shim` under `server/test/`). `readTargetDatabaseVersion` resolves `repoRoot` from `globals.ts`, so its path does not change.

Commit 2:

- `server/src/db/sqlite-version.ts` (new): `MIN_SQLITE_VERSION = '3.51.3'`, `assertSqliteVersion(version = process.versions.sqlite)`, which throws a plain error naming the bundled and required versions. Compare numerically per part, not as strings.
- `server/src/cli.ts`: call `assertSqliteVersion()` in `main()` after the `help` branch and before any command that opens the file (every command except `check-update`), so `serve` refuses before the backup, the import and the worker ([07](../07-database-worker.md) §2, §10: unconditional).
- `oxlint.config.mts`: an override with `files: ['server/**', 'client-web/**', 'client-desktop/**', 'scripts/**']`, `excludeFiles: ['server/src/db/**', 'server/test/**']`, rule `'no-restricted-imports': ['error', { paths: [{ name: 'node:sqlite', message: 'Only server/src/db/ opens a connection (docs/specs/single-owner-sync/07-database-worker.md §4).' }] }]`. Tests are exempt: `server/test/db-backup.test.ts:12`, `db-import.test.ts:13`, `desktop-mode.test.ts:13`, `http-import.test.ts:11` and `helpers/memory-sqlite.ts:13` build fixture files with `DatabaseSync`.
- The dependency-cruiser config from 0.10 (phase-0b's P0T-07, which already has the `node:sqlite` rule, report-only): drop `server/src/db.ts` from the allowed `vrcx/src` importers (it is now under `db/`, which is allowed), and drop `server/src/shims/sqlite.ts` from the allowed `node:sqlite` importers, which leaves that list empty: it is the only file in `server/src` that imports `node:sqlite` today (`:23`; `lock.ts`, `seen-avatars.ts` and the pacer name it only in comments).
- `scripts/coverage.mts`: a per-folder floor of 80% lines and branches for `server/src/db/**` ([08](../08-structure-and-tooling.md) §5). The floors are passed on Vitest's command line today (`scripts/coverage.mts:62-79`), which cannot carry a glob key reliably, so add `folderFloors` to the server suite entry and a `checkFolderFloors(report, floors)` step that reads `coverage/server/coverage-final.json` after the run. Later folders (2.1, 2.2, 3.2, 4.1, 4.2) add entries to the same list. If the moved files measure under 80% today, set the floor at the measured figure less 1.5 points with a comment, and P1-04 raises it to 80.

**Tests**

- `server/test/db/sqlite-version.test.ts` (new): equal, newer patch, newer minor, older patch (`3.51.2`) refused, older major refused, the error text names both versions.
- Every moved module's existing test passes unchanged apart from its import path.

**Docs**

- AGENTS.md §1 "Repository layout": a row for `server/src/db/`. §3.3 title and §4 seam table: `server/src/shims/sqlite.ts` → `server/src/db/connection.ts`. §6.2 checklist "`window.SQLite` contract changed?": same path. §7: one line that the server refuses to start on SQLite older than 3.51.3.
- `server/README.md:84` and `docs/known-limitations.md:16` ("the server alone needs ≥22.5"): the real floor is now a Node whose bundled SQLite is 3.51.3 or later; state both. See open question P1-Q1 for `engines`.
- README "What this fork adds": no bullet (no user-visible feature).

**Release / rollout.** MINOR (server code). No config. An operator on a Node whose SQLite is older sees the start-up refusal; the image's Node 24.21 bundles 3.53.4. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`, with the `db/` floor reported
- [ ] `pnpm run vrcx:check` (no patch change expected)
- [ ] `grep -rn "from 'node:sqlite'" server/src client-web client-desktop scripts` lists only `server/src/db/` (a bare `node:sqlite` also matches comments in `lock.ts` and `seen-avatars.ts`)
- [ ] Boot check: `VRCX_DATABASE=<tmp> pnpm run server -- migrate --create`, then `serve` until `Serving on`
- [ ] `node --import ./server/register-hooks.mts server/src/cli.ts info`

### P1-02 Phase 1 benchmarks, measured first against the pacer

Spec: the measures of [09](../09-tests.md) §2.1 that phase 1 is accepted on. Depends on: 0.11a and 0.11c (large-database generator and the scheduled benchmark job), P1-01.

Landing the benchmarks before the worker gives a baseline. The pacer's figures are the "before" column of the acceptance table in P1-11.

**Changes**

- `server/test/benchmarks/event-loop-blocks.bench.ts` (new; name to match the benchmark job's glob from 0.11a): opens a copy of the seeded large database, then runs each heavy operation alone and records the longest single event-loop block with `perf_hooks.monitorEventLoopDelay({ resolution: 1 })` (`max`, reset per operation):
  - first friend-log reconciliation of 2,000 friends (`initFriendLog`'s write pattern: `setFriendLogCurrentArray` and the per-friend writes; drive it through the store as the harness allows, else replay the same facade calls). This measures `setFriendLogCurrentArray` as 0.1a's patch leaves it: one multi-row `INSERT` with four bound parameters per row (8,000 for 2,000 friends), not the inlined values of today's `friendLogCurrent.js:32-52`, so the pacer baseline must be taken after 0.1a has merged;
  - the read workload (see P1-Q4): `lookupFeedDatabase`, `lookupGameLogDatabase`, `getFriendLogHistory`, `searchFeedDatabase` at their clamped sizes, and one table page read;
  - the `seen_avatars` backfill (`backfill` in `server/src/seen-avatars.ts:129`) and the `entity_cache` backfill (`backfillEntityCache` in `server/src/entity-cache-backfill.ts`);
  - 2,000 statements issued in one turn (S13's load).
- `server/test/benchmarks/frame-delay.bench.ts` (new): the server harness's fake VRChat sends pipeline frames while one 2 s statement runs (a recursive CTE sized to take 2 s on the runner, calibrated at start) and client reads arrive; records, per frame, the time from arrival at the socket to the handler's start. Frame arrival and handler start are read from the hook P1-04 adds; until then this file records end-to-end frame handling time and is marked as the pacer baseline.
- Output: one JSON per run (operation, longest block ms, p99 frame delay ms, Node and SQLite versions, runner) uploaded as an artefact by the benchmark job.

**Tests.** The benchmarks are not tests and do not gate. S13 stays an ordinary scenario (it passes today, [09](../09-tests.md) §2).

**Docs.** A short header comment in each benchmark naming [09](../09-tests.md) §2.1 and the thresholds (50 ms block, 100 ms frame delay).

**Release / rollout.** None (test files only).

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] The benchmark job runs on `workflow_dispatch` on the branch and uploads the JSON; the pacer baseline is pasted into the PR description.

### P1-03 Writer worker and the shared fence

Spec: 1.1, [07](../07-database-worker.md) §2, §2.1. Depends on: P1-01.

The worker lands with its own tests but is not used by any command yet, so `main` behaves as before.

**Changes**

- `server/src/db/worker-protocol.ts` (new): the message types. Requests `{ id, kind: 'statement', method: 'Execute' | 'ExecuteJson' | 'ExecuteNonQuery' | 'ExecuteInsert', sql, args }`, `{ id, kind: 'exec', sql }` (for the gateway's own `ROLLBACK`, checkpoints and pragmas), `{ id, kind: 'close' }`. Replies `{ id, ok: true, result, inTransaction }` and `{ id, ok: false, message, code?, inTransaction }`. `inTransaction` (`DatabaseSync.isTransaction`) after every statement is what the gateway's ownership tracking reads (P1-04).
- `server/src/db/statement-cache.ts` (new): `StatementCache`, a bounded LRU (`Map` re-insertion order; default 256 entries) keyed by SQL text, used only when `args` is non-empty ([07](../07-database-worker.md) §2 "Prepared statements"). After 0.1a's patch, `setFriendLogCurrentArray` and `getAllUserStats` have parameters and a text that changes with the list's length (`@u0` … `@n1999`, `@id0` …), so they are cached, one entry per length; the bound keeps that in check, and the eviction test below uses such a statement.
- `server/src/db/writer-worker.ts` (new): the worker entry. Imports `connection.ts`'s coercion and pragma code only, nothing from `vrcx/src` and no loader hooks (spawned with `execArgv: []`, as `lock-heartbeat-worker.ts` is). Opens the file with the same pragmas as `SQLiteShim.open` (`server/src/db/connection.ts`, from `server/src/shims/sqlite.ts:120-125` plus 0.3's `synchronous=FULL`). Handles messages first in, first out. Before every statement: `Atomics.load(fence, 0)`; once set, if `isTransaction` it runs `ROLLBACK` and every statement fails with the fence's text. Passes the driver's error message through unchanged. `ExecuteJson` stringifies in the worker. On `close`: closes the connection and replies.
- `server/src/db/writer-client.ts` (new): `startWriterWorker(databasePath, { fence, readOnly })` spawns the worker (`new URL('./writer-worker.ts', import.meta.url)`), returns `{ post(request): Promise<reply>, close(deadlineMs): Promise<'closed' | 'terminated'>, onExit(cb) }`. Arguments are coerced on the main thread with `coerceParameter`/`normaliseArgs` (exported from `connection.ts`) before posting, so a bad bind fails as it does today and a `Map` or `Date` never crosses. An unexpected worker `exit` or `error` rejects every pending request and calls the `onExit` callback; the caller exits non-zero ([07](../07-database-worker.md) §2 "Worker exit").
- `server/src/db/fence.ts` (new): `fenceFlag` (an `Int32Array` over a `SharedArrayBuffer`, one per process, created at import), `FENCE_MESSAGE` (today's text from `cli.ts:267`), `isFenced()`, `setFence()`.
- `server/src/db/connection.ts`: `fenceSQLite(reason)` also calls `setFence()`; `#require()` also checks `isFenced()`, so the direct connection and the worker share one flag.
- `server/src/lock.ts`: `acquireLock(databasePath, { onLost, heartbeatMs, fence })`. `startHeartbeat` puts `fence` in the heartbeat worker's `workerData` beside `control`; `runLockHeartbeat` (`lock.ts:425`) does `Atomics.store(fence, 0, 1)` before calling `onLost` when a beat returns `'lost'`. The main-thread fallback (`beatOnMainThread`, `lock.ts:507-515`, reached from `:539`, `:547` and `:556`) does the same, but only when the main thread's event loop runs, so the switch to it is logged at `warn`, and 2.8 later shows it in health ([07](../07-database-worker.md) §2.1, "When the heartbeat runs on the main thread").
- `server/src/lock-heartbeat-worker.ts`: no change beyond passing `workerData` through (it already does).

**Tests**

- `server/test/db/writer-worker.test.ts` (new), against a temp file: row shape (positional arrays), unknown named parameters ignored, error text unchanged (`no such table`, a `UNIQUE` failure), `ExecuteInsert` 0 on `INSERT OR IGNORE`, statement order kept, `ExecuteJson` equals `JSON.stringify(Execute)`, the LRU evicts past its bound and never caches a parameterless statement, `close` confirms.
- Fence ([07](../07-database-worker.md) §2.1, [09](../09-tests.md) §2.2): a fence set while statements are queued in the worker runs none of them (queue 50 inserts behind a slow statement, set the flag, count rows); a fence set inside an open transaction rolls it back at `COMMIT`; the heartbeat worker sets the flag while the main thread is blocked (`Atomics.wait` on the main thread for longer than a short `heartbeatMs`, after replacing the lock file's token so the beat sees `'lost'`; assert the flag is set when the main thread resumes, before any `onLost` callback runs).
- Worker exit: `process.kill`-free test using a worker that throws on a sentinel message; every pending request rejects and `onExit` fires.
- `server/test/lock.test.ts`: `fence` in `acquireLock` options, including the main-thread fallback.
- `server/test/sqlite-shim.test.ts`: `fenceSQLite` sets the shared flag.

**Docs.** Header comments in each new file. AGENTS.md is updated when the worker is used (P1-05).

**Release / rollout.** MINOR by the planner (server code), no behaviour change: nothing spawns the worker yet. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main` (70% of added lines; `db/` floor)
- [ ] `pnpm run vrcx:check`

### P1-04 Gateway: scopes, transaction ownership, stall rule, priority and timing

Spec: 1.1, [07](../07-database-worker.md) §3.1, §3.2, §3.4, §3.5. Depends on: P1-03.

Still not wired into a command. `scopeDatabaseCalls` moves here and the pacer imports it, so both share one `AsyncLocalStorage` until P1-10.

**Changes**

- `server/src/db/scopes.ts` (new): moves `callScope`, `runAsSeparateCaller` and `scopeDatabaseCalls` out of `server/src/db/sqlite-pacer.ts:88-118` unchanged in behaviour; the pacer imports them. Adds:
  - a `Scope` class instead of the bare `{}` store: `id`, `lane`, `closed`, and a `statements: Set<Promise>` the gateway fills (used by P1-07);
  - a second `AsyncLocalStorage`, `laneStore`, with `runInLane('interactive' | 'background', fn)`. The lane is separate from the call scope on purpose: if pipeline frames shared one call scope they would own each other's transactions. Default lane `background`.
  - `runAsSeparateCaller(fn, { lane = 'background' })`: `callScope.exit` then a fresh scope, as [07](../07-database-worker.md) §3.1 says.
- `server/src/db/gateway.ts` (new): `class Gateway` with the `window.SQLite` methods (`Execute`, `ExecuteJson`, `ExecuteNonQuery`, `ExecuteInsert`, each returning a promise) plus `exec(sql)` for server code. It holds statements itself and keeps at most `maxInFlight` (default 4) posted to the worker:
  - **Ownership** ([07](../07-database-worker.md) §3.2): a statement matching `^\s*BEGIN\b` is posted only when nothing is in flight; after it, only the owner's statements are posted until a reply reports `inTransaction: false`. A transaction opened by anything else, or with no scope, has no known owner and is treated as the pacer treats it today (statements from any caller run inside it). The owner's second `BEGIN` fails at once.
  - **Stall rule**: an owner statement in flight counts as activity; silence is measured from the worker's reply to one owner statement until the owner's next statement, and only while others wait. After `TRANSACTION_STALL_MS` (5 s, moved from the pacer) the gateway posts `exec('ROLLBACK')`, marks the owner expired, and rejects its later statements with the pacer's message (a `ROLLBACK` from it is a no-op).
  - **Priority** ([07](../07-database-worker.md) §3.4): when picking the next statement, the open transaction's owner first, then `interactive` lane, then `background`; within one scope, order is kept.
  - **Closed scopes**: a statement carrying a scope that has closed is treated as a separate caller (not an owner, not waited for).
  - **Refusal** after `stopAccepting()` (used by P1-06): new statements reject with a shutdown error.
- `server/src/db/gateway-stats.ts` (new; [07](../07-database-worker.md) §3.5): queue depth, in flight, per-statement time (posted to reply), and an event-loop monitor (`monitorEventLoopDelay`) whose `max` is sampled and reset per lane on a 1 s interval (`unref`). Exposed as `gateway.stats()`; there is no health endpoint yet (phase 2, [04](../04-sync-channel.md) §9), so it is logged at `debug` once a minute and read by the benchmarks.
- `server/src/globals.ts`: in `installWebSocketUserAgentPolyfill`'s `UserAgentWebSocket` (`globals.ts:157-170`), an `onmessage` accessor that stores the handler wrapped as `(event) => runInLane('interactive', () => handler(event))` and records the frame's arrival time for the benchmark of P1-02. Upstream assigns `socket.onmessage` once (`vrcx/src/services/websocket.js:120`); no call site changes.
- `server/src/seen-avatars.ts:211` and `server/src/entity-cache-backfill.ts:400`: start the backfill through `runAsSeparateCaller(() => backfill(prefix))` ([07](../07-database-worker.md) §3.1). Under the pacer this changes nothing visible; it is what lets P1-07's reply skip the backfill.
- `server/src/db/database.ts`: `openDatabase(options)` gains `connection?: 'direct' | 'worker'` (default `'direct'`). `'worker'` starts the writer (P1-03) and installs a `Gateway` as `window.SQLite`; `'direct'` keeps today's `installSQLiteGlobal` (pacer). `DatabaseHandle` gains `sql` (the object installed as `window.SQLite`, so fork code can `await handle.sql.Execute(...)` in either mode) and `close(): Promise<void>`; `sqlite` becomes `SQLiteShim | null` (null in worker mode).

**Tests**

- `server/test/db/gateway.test.ts` (new), on a real worker and temp file. Port every case of `server/test/sqlite-pacer.test.ts` that is about ownership: a second caller's statements wait for the open transaction; a second caller's `BEGIN` waits rather than failing; the owner's second `BEGIN` fails; an unknown-owner transaction admits everyone. New cases from [09](../09-tests.md) §2.2: a transaction whose second statement takes longer than `TRANSACTION_STALL_MS` while another caller waits is not rolled back (use a recursive CTE as the slow statement and `stallMs: 200` in the constructor); a transaction whose owner sends nothing for that long after a reply is rolled back and its `COMMIT` fails. Priority: with 100 background statements queued, an interactive statement is posted before the remaining background ones; order within one scope kept. `maxInFlight` respected. A closed scope's late statement neither owns nor is waited for.
- `server/test/db/scopes.test.ts` (new): `runAsSeparateCaller` leaves the outer scope (`callScope.exit`); the lane store is independent of the call scope; `scopeDatabaseCalls` behaviour as before (port the `scopeDatabaseCalls` describe block of `sqlite-pacer.test.ts:295`).
- `server/test/globals.test.ts`: the `onmessage` accessor runs the handler in the interactive lane and still delivers the event.
- `server/test/seen-avatars.test.ts`, `server/test/entity-cache-backfill.test.ts`: the backfill runs outside the `initUserTables` call's scope.

**Docs.** Header comment of `gateway.ts` carries the rules above (it replaces the pacer's header in P1-10). AGENTS.md waits for P1-05.

**Release / rollout.** MINOR by the planner. Behaviour change limited to the backfills' scope (no visible effect under the pacer) and the `onmessage` wrapper. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`; raise the `db/` floor to 80% here if P1-01 had to start lower
- [ ] `pnpm run vrcx:check`

### P1-05 Long-running commands on the worker; fork modules through the gateway

Spec: 1.2, [07](../07-database-worker.md) §4, §10. Depends on: P1-04. D13 stays open: `login` moves to the worker and still takes no lock.

This is the PR that changes the running server.

**Changes**

- `server/src/cli.ts`:
  - `serve` (`:647` on), `pipeline` (`:545` on) and `login` (`:505`) call `openDatabase({ ...openOptions, create: false, connection: 'worker' })`. The short commands keep `'direct'` ([07](../07-database-worker.md) §10).
  - `pipeline`: take the lock (`waitForForeignLock`, `acquireLock`) **before** `openDatabase`, as `serve` does (`:667-670`), so the writer never opens the file without the lock (today it opens at `:546` and locks at `:549-550`).
  - `acquireLock(..., { onLost: lockLoss.report, fence: fenceFlag })` in `serve` and `pipeline`.
  - Shutdown, minimal form: replace each `await flushPacedSQLite()` (`:510`, `:580`, `:872`) with `await handle.close()`, which drains the gateway (no deadline yet) and closes the worker, before `releaseLock`. When `lostLock` is true, `handle.close()` does not wait for the queue (the fence fails it). P1-06 adds the full order.
  - The gateway's worker-exit callback logs the error and ends `waitForShutdown` with exit code 1.
- `server/src/cookies.ts` ([07](../07-database-worker.md) §4): `attach(sql)` takes `handle.sql` and becomes `async`; `load()` and `save()` become `async`. The change counter: a private `#changes` incremented wherever `#dirty = true` is set today (`store`, `serialize`, `deserialize`, `clear`, `markDirty`); `save()` records the counter it serialised and, after the awaited write, clears `#dirty` only if `#changes` has not moved. A failed write leaves it dirty. Callers in `server/src/shims/webapi.ts:113`, `:117`, `:204` keep calling `save()`/`clear()` without awaiting (they are fire-and-forget today); add `.catch` logging so a rejection is not unhandled.
- `server/src/webapi-init.ts`: `installWebApi` becomes `async` (awaits `attach` and `load`); `bootstrapSession` in `cli.ts:199` awaits it.
- `server/src/public-api-routes.ts`: `computeTogether` becomes `async` and uses `await handle.sql.Execute(...)` (`:87`, `:92`); its two callers (`:399`, `:578`) await it.
- `server/src/activity-cache.ts`: `clearActivityCache(sql)` becomes `async` over `handle.sql`; `resetActivityCacheIfRulesChanged` awaits it; the `reset-activity-cache` command (`cli.ts:377`) awaits it.
- `server/test/harness` (from 0.11a): nothing to change if the harness starts `serve` as a child process; confirm the scenario files now run against the worker.

**Tests**

- `server/test/cookies.test.ts`: the cookie set while a save is in flight is in the database after the next save ([09](../09-tests.md) §2.2 "Cookie store"); a failed save leaves the jar dirty; `load` after `attach` on a fresh database.
- `server/test/activity-cache.test.ts`, `server/test/public-api-pictures.test.ts` (and the public API route tests that hit `computeTogether`): updated for `async`, run in both `direct` and `worker` modes.
- `server/test/db/worker-mode.test.ts` (new): `openDatabase({ connection: 'worker' })` runs `migrate`, `initUserTables`, a feed write and a read through upstream's facade; `handle.close()` writes everything queued before it resolves (the regression guard for removing `flushPacedSQLite` from these commands).
- Scenarios: **S27** turns from expected failure to an ordinary test (it runs in the nightly and acceptance runs, [09](../09-tests.md) §2.3; run it locally in this PR). **S13** stays green.

**Docs**

- AGENTS.md §1 diagram box "sole owner of VRCX.sqlite3": add "SQLite in a worker thread". §3.3: replace the pacer paragraph with the writer worker and gateway (short commands keep a direct connection; the pacer remains for them until P1-10). §3.7 last row: the advice that long jobs must yield now applies to main-thread work only; database statements no longer hold the loop.
- `server/README.md` "Commands": `login` uses the worker and still takes no lock (D13).
- README "What this fork adds": none (a fix of stalls, REL-6, REL-8, REL-9, DB-9; [10](../10-delivery-plan.md) §4).

**Release / rollout.** MINOR. No config. Operators see the same commands; a lost lock still exits 1. Rollback: redeploy the previous image (no data change).

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`
- [ ] `pnpm run vrcx:check`, `node scripts/check-upstream-format.mts` (no upstream lines expected)
- [ ] Boot check: `VRCX_DATABASE=<tmp> pnpm run server -- migrate --create`, then `serve` until `Serving on`; Ctrl-C exits 0 and leaves no lock file
- [ ] S27 passes locally against the large database; the integration job is green
- [ ] Against a copy of a real database (AGENTS.md §6.3): `serve` boots, logs in, streams, and shuts down cleanly

### P1-06 Pragmas, checkpoints, maintenance and shutdown order

Spec: 1.3, [07](../07-database-worker.md) §2.2, §5. Depends on: P1-05. Open values: P1-Q2.

**Changes**

- `server/src/db/writer-worker.ts`: `PRAGMA journal_size_limit=<P1-Q2, proposed 67108864>` at open. `synchronous=FULL` stays (0.3).
- `server/src/db/maintenance.ts` (new): `startCheckpoints(gateway, { passiveMs, truncateMs })`. `wal_checkpoint(PASSIVE)` every `passiveMs` through `gateway.exec` in the `background` lane. `wal_checkpoint(TRUNCATE)` every `truncateMs`, only when the gateway reports no open transaction; the worker sets a short `busy_timeout` around it (proposed 1 s) and restores `5000`, so a busy result means "skipped this time", logged at `debug`. Both timers `unref` and stop on `stopAccepting()`.
- `server/src/db/gateway.ts`: maintenance methods (`vacuum`, `optimize`) need no special path: they are ordinary statements to the worker and wait as non-owners for any open transaction. The gateway refuses maintenance (and every statement) after `stopAccepting()`.
- `server/src/db/gateway.ts`: `drain({ deadlineMs = 5000 })`: waits for held and in-flight statements; at the deadline rejects what is still held with a shutdown error and, if a transaction is open, posts `ROLLBACK`. Skipped when `isFenced()`.
- `server/src/db/writer-client.ts`: `close(deadlineMs = 2000)` sends `close`, waits for the confirmation, else `worker.terminate()`.
- `server/src/cli.ts` `serve` shutdown (`:842-879`), in the order of [07](../07-database-worker.md) §2.2:
  1. close listeners and sockets, as today;
  2. stop producers: `closeWebSocket()` (upstream export, `vrcx/src/services/websocket.js:157`), the stopper `superviseSession` returns (discarded at `cli.ts:774` today; keep it), the stopper `scheduleSessionRestoreRetries` resolves to (discarded at `:790`), the checkpoint timers; then `gateway.stopAccepting()`. Upstream's update loop has no stop (`vrcx/src/stores/updateLoop.js:143`); from here its statements are refused and its `try/catch` (`updateLoop.js:139-142`) logs them with `console.error(err)` (`:141`); under P1-Q3 as this plan recommends, the refusal is a `ShutdownError`, and from this step `serve` wraps `console.error` to drop a call whose only argument is one, so any other error still shows;
  3. `await gateway.drain({ deadlineMs: 5000 })`;
  4. `await writer.close(2000)`;
  5. `releaseLock`, then return the exit code.
     `pipeline` uses the same helper, `shutdownDatabase(handle, { lostLock })`, in `server/src/db/database.ts`.
- `server/src/db/database.ts` `openDatabase` (worker mode): start the checkpoints after migration (`serve` only).

**Tests**

- `server/test/db/shutdown.test.ts` (new; [09](../09-tests.md) §2.2 "Shutdown"): with statements held, they complete before close when under the deadline and fail with the shutdown error past it; with an open transaction past the deadline, it is rolled back (row absent after reopen); a worker that does not confirm `close` is terminated; the lock is released only after the worker has closed or been terminated (spy order); with the fence set, drain does not wait; after step 2 a statement is refused with a `ShutdownError`, which the wrapped `console.error` drops, while another error passed to it is still printed (P1-Q3).
- `server/test/db/maintenance.test.ts` (new): `journal_size_limit` reads back; `PASSIVE` runs on the interval; `TRUNCATE` is skipped while a transaction is open and when the busy timeout trips; `VACUUM` requested while another caller's transaction is open waits and then runs; maintenance after `stopAccepting()` is refused.

**Docs**

- AGENTS.md §3.3: pragmas (`journal_size_limit`, the checkpoint timers) and the shutdown order in one paragraph.
- `server/README.md`: a note that `docker stop` gives 10 s by default and a `VACUUM` still running at `SIGKILL` is rolled back by SQLite; the next start may wait up to 60 s for the stale lock ([07](../07-database-worker.md) §2.2).

**Release / rollout.** MINOR. No config. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`
- [ ] `pnpm run vrcx:check`
- [ ] Boot check as P1-05; `docker stop` on a local image exits within the 10 s and leaves no lock file

### P1-07 Settled statements, a scope for every RPC target, the provisional `user` allow-list

Spec: 1.4 without the outer transaction, [07](../07-database-worker.md) §3.1 (last rule), §3.3; [appendix A](../appendix-a-database-methods.md) §7.1. Depends on: P1-06; 0.1a and 0.1c merged (they own `rpc.ts`'s shape).

**Changes**

- `server/src/db/gateway.ts`: every statement is added to its scope's `statements` set. `settled(scope)` returns once every statement the scope issued has settled, and the first rejection among them, if any.
- `server/src/rpc.ts` `dispatchRpc` (`:92-150`, or its 0.1c successor): for **every** target, run the call inside a new scope in the `interactive` lane (`runAsSeparateCaller(fn, { lane: 'interactive' })` from `scopes.ts`), await the method, close the scope, then `await gateway.settled(scope)`. If the method resolved but one of its statements was rejected (a dropped promise, [01](../01-problems.md) §7), reply `{ ok: false, error: <driver text> }`. In direct mode (tests, short commands) the pacer adds each statement it runs or queues to the same set (a few lines in `PacedSQLite#call`, `server/src/db/sqlite-pacer.ts`), so `settled` is one function for both modes; that code goes with the pacer in P1-10. Scopes nest: `scopeDatabaseCalls` reuses the dispatcher's scope (`callScope.getStore() ?? new Scope()`), so facade calls inside an RPC are the RPC's.
- `server/src/db/user-writes.ts` (new): `PROVISIONAL_USER_WRITES`, the concrete method names of [appendix A](../appendix-a-database-methods.md) §7.1 (the `user` rows of §1 including `addFriendLogHistoryArray`, `initTables`, `initUserTables`; the rows "`event` from phase 4, `user` before"), with the ellipsis patterns expanded against today's facade (for example `addFriendToLocalFavorites`, `removeFriendFromLocalFavorites`, `addPrintToFavorites`, `removePrintFromFavorites`). `NEVER_WRAPPED`: `vacuum`, `optimize`, and the `feed-dedup` methods. `isWrappedUserWrite(method)`. Not used for wrapping until P1-09; used now by the tests and logged per RPC at `debug`.
- `server/src/feed-dedup.ts`: export `FEED_DEDUP_METHODS = Object.keys(DEDUP_CONFIGS)` (`:81`) so `user-writes.ts` and the tests read the same list.

**Tests**

- `server/test/db/settled.test.ts` (new): a method that drops its statement's promise and whose statement fails replies `ok: false` with the driver's text; one that succeeds replies after its row is readable; the reply to `initUserTables` with the server's own id arrives when its own statements have settled, not after the seen-avatars and entity-cache backfills, and a backfill statement issued while the call's transaction is open waits for it ([07](../07-database-worker.md) §3.1 test); a watcher that writes on a config change (a Vue `watch` on a ref the test changes from inside a `config.setString` RPC) stays outside the RPC's scope; a `config`, `webapi` (cookie save) and `apikeys` call each get a scope.
- `server/test/db/user-writes.test.ts` (new), fail-closed: enumerate every own function of the real `database` facade (via `openDatabase` direct); each method is in exactly one of `PROVISIONAL_USER_WRITES`, `NEVER_WRAPPED`, the read prefixes (`get`, `lookup`, `search`, `has`), `SERVER_ONLY_DB_METHODS` (`server/src/rpc-db-policy.ts:33`), or an explicit `NOT_WRAPPED_EVENT` list (appendix A's `event` rows); a method in none fails the test, so a new upstream method needs a decision. `addFriendLogHistoryArray` has a single caller in `vrcx/src` (appendix A §7, the pin it asks for).
- `server/test/rpc.test.ts`: existing cases pass with the scope wrapper.

**Docs**

- AGENTS.md §4 seam table, "DB repository" row: the RPC reply waits for every statement the call caused.
- Header comment of `user-writes.ts`: provisional until the manifest of 3.1 replaces it ([05](../05-commit-gate.md) §1).

**Release / rollout.** MINOR. Visible change: a client write whose statement fails now gets an error instead of "ok" (phase 1 acceptance). Client code already handles `ok: false` from RPC. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`
- [ ] `pnpm run vrcx:check`
- [ ] The access-control tests of 0.1 (S36, S42 to S44) still pass

### P1-08 Spike SP7: upstream transactions as savepoints

Spec: SP7, [09](../09-tests.md) §6; [07](../07-database-worker.md) §3.3. Depends on: P1-04 (the gateway it will run in). Can run in parallel with P1-05 to P1-07.

**Changes**

- `server/test/db/sp7-savepoints.test.ts` (new), with the rewrite as a local helper in the test file (the production version lands in P1-09). It runs the real `replaceActivitySessionsV2`, `appendActivitySessionsV2` (`vrcx/src/services/database/activityV2.js:251-284`) and `saveMutualGraphSnapshot` (`vrcx/src/services/database/mutualGraph.js:35-107`, both `COMMIT`s) through a gateway that wraps the call in `BEGIN IMMEDIATE`/`COMMIT` and rewrites `BEGIN` → `SAVEPOINT x`, `COMMIT` → `RELEASE x`, `ROLLBACK` → `ROLLBACK TO x` then `RELEASE x` (two worker statements: `prepare()` refuses multi-statement SQL). Pass criteria, one test each:
  - the three methods commit with the outer transaction, and their rows are absent if the outer transaction rolls back;
  - upstream's own `ROLLBACK` path (force an error inside the method, e.g. a `NOT NULL` violation in one row) undoes only its savepoint, and earlier statements of the outer transaction survive;
  - a transaction-ending error is reported with its own text, not "no such savepoint": `SQLITE_FULL` by `PRAGMA max_page_count` set just above the current size, and `SQLITE_BUSY` by a second connection holding a write lock with `busy_timeout=0` on the gateway side for the test; `IOERR` and `NOMEM` are not injectable from Node and are covered by the rule "after an error, if the reply says `inTransaction: false`, report the original error";
  - the outer `BEGIN IMMEDIATE` holds the write lock from the start (a second connection's write gets `SQLITE_BUSY` right after `BEGIN IMMEDIATE`).
- `docs/decisions/<next>-sp7-savepoints.md` (new MADR record, in the folder 0.15 creates): the question, the result of each criterion, and the decision: P1-09 proceeds, or the fallback of [07](../07-database-worker.md) §3.3 (record before and after) is chosen for every write and P1-09 is dropped.

**Tests.** The spike file is the test; if SP7 passes it stays in the suite as the savepoint tests of [09](../09-tests.md) §2.2 and imports the production rewrite after P1-09.

**Docs.** The decision record.

**Release / rollout.** None (test and docs only).

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`, `pnpm run test:server`
- [ ] The decision record states pass or fallback for each criterion, and the owner has approved it

### P1-09 One transaction per user write

Spec: 1.4's outer transaction, [07](../07-database-worker.md) §3.3. Depends on: P1-07, P1-08 **passed**. If SP7 failed, this PR is not built; phase 2's 2.7 uses the two-step record for every write.

**Changes**

- `server/src/db/savepoint.ts` (new): `rewriteForSavepoint(sql, name)` returning the statement list of the table in [07](../07-database-worker.md) §3.3; exact matches only (`^\s*BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?\s*;?\s*$`, `COMMIT`/`END`, bare `ROLLBACK`), anything else unchanged.
- `server/src/db/gateway.ts`: `runInTransaction(scope, fn)`: posts `BEGIN IMMEDIATE` as the scope's owner, marks the scope `outer`, runs `fn`, awaits `settled(scope)`, then `COMMIT`, or `ROLLBACK` on any error. While a scope is `outer`, its `BEGIN`/`COMMIT`/`ROLLBACK` are rewritten with a per-scope savepoint name. After an error whose reply reports `inTransaction: false`, the gateway rejects the scope's later statements with the original error's text and the call fails with it ([07](../07-database-worker.md) §3.3). The stall rule applies to the outer owner as to any owner.
- `server/src/rpc.ts`: for `target === 'db'` and `isWrappedUserWrite(method)`, `dispatchRpc` runs the call through `runInTransaction`. `config` writes are not wrapped in phase 1 (3.5 adds the version row, [05](../05-commit-gate.md) §8.4).

**Tests**

- `server/test/db/user-write-transaction.test.ts` (new): a wrapped write whose second statement fails leaves no row from its first; a wrapped `saveMutualGraphSnapshot` and `replaceActivitySessionsV2` over RPC commit with the outer transaction; a `feed-dedup` method and `vacuum` are never wrapped (the transaction state seen by a probe statement inside them is `false`); `initUserTables` over RPC with the server's own id is wrapped and its backfills run after the commit.
- `server/test/db/sp7-savepoints.test.ts`: now against the production rewrite.

**Docs.** AGENTS.md §4 "DB repository" row: allow-listed client writes run in one transaction. Header comment of `gateway.ts`.

**Release / rollout.** MINOR. No config. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`
- [ ] `pnpm run vrcx:check`
- [ ] A copy of a real database: open the Activity and Mutual Graph views in a client against `serve` (they call the three methods) and check the rows

### P1-10 Delete the pacer

Spec: 1.5, [07](../07-database-worker.md) §8. Depends on: P1-07 (and P1-09 if built). Can merge before P1-09.

**Changes**

- Delete `server/src/db/sqlite-pacer.ts` (moved there in P1-01) and `server/test/sqlite-pacer.test.ts` (its ownership and scope cases were ported in P1-04).
- `server/src/db/connection.ts`: delete `flushPacedSQLite` and the `pacedSQLite` variable; `installSQLiteGlobal(instance)` sets `globalThis.SQLite = instance` (the direct shim; short commands run synchronously, as before the pacer).
- `server/test/feed-dedup.test.ts:18`, `:299`, `:405`: drop `flushPacedSQLite` (direct mode is synchronous).
- `server/test/sqlite-shim.test.ts:8`: drop the `PacedSQLite` import and its cases.
- `server/src/seen-avatars.ts:114-118` comment: database calls on the long-running server are off the main thread; the batch yield stays (row mapping still runs on the main thread, [07](../07-database-worker.md) §9).

**Tests.** The suite without the pacer. S13 still passes (now because statements run off the main thread). `grep -rn "sqlite-pacer\|PacedSQLite\|flushPacedSQLite" server` is empty.

**Docs**

- AGENTS.md §3.3: remove the time-slicer paragraph and its `flushPacedSQLite` sentence; the header of `gateway.ts` is the reference.
- `docs/known-limitations.md`: nothing references the pacer today; no change.

**Release / rollout.** MINOR. Short CLI commands lose the pacer's slicing, which mattered only inside `serve`. Rollback: redeploy.

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] `node scripts/coverage.mts --base=main`
- [ ] `pnpm run vrcx:check`
- [ ] Boot check as P1-05; `migrate`, `tables`, `query`, `reset-activity-cache`, `dedupe-group-changes` against a copy of a real database

### P1-11 Phase 1 acceptance and the read-worker decision

Spec: phase 1 "Accept" ([10](../10-delivery-plan.md) §2), [07](../07-database-worker.md) §9, D3. Depends on: P1-10 (and P1-09 if built).

**Changes**

- Run the benchmark job (P1-02) on `main` three times. Record in the PR description, beside the pacer baseline: longest single block per operation (threshold 50 ms) and frame handler start delay during S27's 2 s statement (threshold 100 ms).
- `docs/decisions/<D3 record>` (the record 0.15 creates for D3): the figures and the decision: build the read worker (P1-12) only if a client read pushes frame delay past 100 ms or a read operation's block past 50 ms.
- The acceptance run of the integration job ([09](../09-tests.md) §2.3: the nightly set runs on each phase's acceptance PR): S13 and S27 green.

**Tests.** None new.

**Docs.** AGENTS.md §8 "Status": one line, SQLite runs in a worker thread. `docs/known-limitations.md`: if the read worker is not built, one bullet: a large client read still costs main-thread time in proportion to its rows ([07](../07-database-worker.md) §9).

**Release / rollout.** None by itself (docs). Merge `release/next` for the phase's MINOR after this PR, with release notes that say the MINOR changes no data and rolls back by redeploying.

**Done when**

- [ ] Figures recorded; D3 record updated and approved by the owner
- [ ] `pnpm run format:check`

### P1-12 Read worker (only if D3 says build it)

Spec: 1.6, [07](../07-database-worker.md) §6. Depends on: P1-11 deciding "build".

**Changes**

- `server/src/db/read-worker.ts` (new): a second worker with a read-only connection that loads upstream's data layer. Unlike the writer it needs the loader hooks: spawn with `execArgv: ['--import', <path of server/register-hooks.mts>]`, install `globalThis.SQLite` over its own read-only `SQLiteShim`, import `vrcx/src/services/database/index.js`, install the fork's read methods (`getSeenAvatarsByOwner` from `server/src/seen-avatars.ts`), run whole `read` methods and return the RPC codec's encoding (`server/src/rpc-codec.ts`) as a string the main thread forwards.
- `server/src/db/gateway.ts`: mirror `dbVars` changes (`initUserTables`, `setMaxTableSize`, `setSearchTableSize`; `vrcx/src/services/database/index.js:22-27`, `:53`, `:57`, `:61`) to the read worker before its next read.
- `server/src/rpc.ts`: `db` methods with a read prefix go to the read worker.
- `server/src/db/database.ts`: create `notification_delivery` at start-up in the writer, so `getNotificationDeliveries` never writes on the read-only connection ([07](../07-database-worker.md) §6).

**Tests.** `server/test/db/read-worker.test.ts` (new): every read method returns what the main thread returns, for a seeded database; `dbVars` mirroring after `initUserTables`; the read worker refuses a write. Benchmarks re-run.

**Docs.** AGENTS.md §3.3 and §4; `server/README.md` if memory use changes visibly; remove the `known-limitations` bullet of P1-11.

**Release / rollout.** MINOR. Rollback: redeploy.

**Done when**

- [ ] As P1-10, plus the benchmark figures meet the thresholds and are recorded in the D3 record

## Order and parallelism

```
P1-01 ──> P1-02 (benchmarks, baseline)
P1-01 ──> P1-03 ──> P1-04 ──> P1-05 ──> P1-06 ──> P1-07 ──┬──> P1-10 ──> P1-11 ──> P1-12 (if D3)
                      └──> P1-08 (SP7) ───────────────────┴──> P1-09 (if SP7 passes) ──> P1-11
```

- P1-02 runs in parallel with P1-03 and P1-04; it must merge before P1-05 so the baseline is measured on the pacer.
- P1-08 runs in parallel with P1-05 to P1-07.
- P1-09 and P1-10 are independent of each other; both precede P1-11.
- Phase 2 can start its non-database items after P1-07; its 2.7 needs P1-08's decision ([10](../10-delivery-plan.md) §2).

## Phase acceptance

| Acceptance item ([10](../10-delivery-plan.md) §2, phase 1)                             | Delivered by                                         |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| S27 passes with the CI limits of [09](../09-tests.md) §2                               | P1-05 (turned), P1-11 (acceptance run)               |
| S13 passes (regression guard)                                                          | every PR; P1-10 (without the pacer), P1-11           |
| Longest single block per heavy operation under 50 ms (benchmark job, compared by hand) | P1-02 (measure), P1-05 (worker), P1-11 (recorded)    |
| A pipeline frame's handler starts within 100 ms during S27's 2 s statement             | P1-04 (interactive lane, arrival hook), P1-05, P1-11 |
| A client write whose statement fails gets an error, not "ok"                           | P1-07                                                |
| One transaction per allow-listed user write, once SP7 has passed                       | P1-08, P1-09                                         |
| Pacer and its flush deleted                                                            | P1-10                                                |
| Read worker built only on the measurement (D3)                                         | P1-11, P1-12                                         |
| `db/` coverage floor 80% ([10](../10-delivery-plan.md) §1)                             | P1-01, P1-04                                         |

## Risks and open questions

**Decisions to take before a PR starts (owner decides)**

- **D13** (before P1-05): `login` takes the lock or not. This plan follows the spec and keeps it lock-free; if D13 is taken as recommended, P1-05 adds `waitForForeignLock`/`acquireLock` to `login` (cli.ts:505) and its refusal text.
- **D3** (P1-11): build the read worker.
- **SP7 result** (P1-08): proceed to P1-09 or choose the fallback.

**Open questions** (each recorded in [10](../10-delivery-plan.md) §8 under the same id, with the recommendation given here)

- **P1-Q1.** Node floor. With the SQLite check, which Node versions can run the server? Node 24.21.0 bundles 3.53.4; whether 24.15.0 (the `engines` floor in `package.json:43` and `server/package.json:30`) bundles 3.51.3 or later is not checked here. Raise `engines` to the first 24.x that does, or rely on the runtime check; either way the two documents P1-01 edits change. Owner decides in P1-01.
- **P1-Q2.** Values for `journal_size_limit`, the `PASSIVE` interval, the `TRUNCATE` interval and its busy timeout. Proposed, as in [07](../07-database-worker.md) §5: 64 MiB, 5 minutes, 1 hour, 1 s. SQLite's own `wal_autocheckpoint` (1,000 pages) keeps running inside the worker, so the `PASSIVE` timer matters only for a quiet server. Blocks P1-06.
- **P1-Q3.** Upstream's update loop cannot be stopped without a patch (`updateLoop.js:143` re-arms itself; `session.ts:126` says so). At shutdown its statements are refused from step 2 and its `catch` logs one error per tick until exit. Accept, or give the refusal a shutdown error class the logger skips. The spec recommends both: [10](../10-delivery-plan.md) §8 says accept unless the noise shows, [07](../07-database-worker.md) §2.2 says the quiet error ("Spec discrepancies", item 13). This plan builds the quiet error class in P1-06 if the owner has not decided by then: it is a few lines in the gateway and in `serve`'s shutdown, and keeps a real failure visible in the last seconds of a log. Blocks P1-06.
- **P1-Q4.** "The audit's read workload". [09](../09-tests.md) §2.1 and [07](../07-database-worker.md) §6 now list it, as P1-02 proposes; the owner confirms it before P1-02 records the baseline.

**Risks**

- **Cross-scope reordering.** The priority order lets a later interactive read run before an earlier background write from another scope. The spec allows interleaving across scopes ([07](../07-database-worker.md) §3.4); a reader that relied on a background write landing first would now see the old state. Mitigation: the gateway tests pin that order is kept within a scope; review the server's own read-after-write paths in P1-04 (`feed-dedup` reads the row it wrote inside one scope, so it is unaffected).
- **More than one statement in flight and `BEGIN`.** With four in flight, another scope's statement posted before a `BEGIN` reply would run inside the transaction. P1-04 posts `BEGIN` only when nothing is in flight. A transaction opened without `BEGIN` (unknown owner) is detected only on the reply; that case is the pacer's "unknown owner" rule today and stays so.
- **Structured-clone cost.** Rows still deserialise on the main thread ([07](../07-database-worker.md) §9). A large client read can still block; the clamps of 0.1a/3.1 and the D3 measurement are the mitigation.
- **Worker crash mid-transaction.** By design the process exits; SQLite rolls back the open transaction on the next open. The supervisor (Docker restart policy) must be set; `server/README.md`'s compose example already restarts.
- **Conflicts with phase 0.** P1-01 moves `server/src/shims/sqlite.ts`, which 0.3 edits, and P1-07 edits `server/src/rpc.ts`, which 0.1a and 0.1c rewrite. Both are ordered after those PRs; a late phase-0 PR must rebase onto the moved paths.
- **The `onmessage` accessor** in `globals.ts` assumes upstream assigns `socket.onmessage` (it does, `websocket.js:120`). If upstream moves to `addEventListener('message', ...)`, frames lose the interactive lane silently. Add a contract test in P1-04 that the pipeline socket's message handler runs in the interactive lane (fails closed if no handler was seen).

## Spec discrepancies

The eleven items this plan found were folded into the spec on 9 December 2026 ([11](../11-review.md) §11.4, R4-30 to R4-37, plus R4-5 and R4-28). Each keeps its number. Items 12 to 14 are open; they were found while bringing this plan in line with the corrected spec.

1. **Only `server/src/db/` imports `node:sqlite`, but tests build fixture databases with it.** Fixed in the spec, 9 December 2026: tests and the harness are exempt ([07](../07-database-worker.md) §4; [08](../08-structure-and-tooling.md) §2; [10](../10-delivery-plan.md) §2 item 1.2; R4-30).
2. **The SQLite 3.51.3 floor left the documented Node floor unchanged** (`server/README.md:84`, `docs/known-limitations.md:16`). Fixed in the spec, 9 December 2026 ([07](../07-database-worker.md) §2 "Node floor"; R4-31). Which Node versions qualify stays open as P1-Q1.
3. **No values for `journal_size_limit` and the checkpoints; `wal_autocheckpoint` not mentioned.** Fixed in the spec, 9 December 2026: [07](../07-database-worker.md) §5 proposes the values and names `wal_autocheckpoint` (R4-31). The values stay open as P1-Q2.
4. **How pipeline frames are recognised as interactive.** Fixed in the spec, 9 December 2026: the `onmessage` accessor on `UserAgentWebSocket`, the lane kept apart from the call scope, and a contract test ([07](../07-database-worker.md) §3.4; R4-32).
5. **`BEGIN` with other statements in flight.** Fixed in the spec, 9 December 2026: "`BEGIN` is sent alone" ([07](../07-database-worker.md) §3.2; R4-33).
6. **The update loop cannot be stopped, and `serve` discards the session stoppers** (`server/src/cli.ts:774`, `:790`). Fixed in the spec, 9 December 2026 ([07](../07-database-worker.md) §2.2; R4-34). The log noise at shutdown stays open as P1-Q3.
7. **`pipeline` opens the database before the lock, and the main-thread heartbeat breaks the fence's premise.** Fixed in the spec, 9 December 2026: the lock first, and the fallback's weaker guarantee stated ([07](../07-database-worker.md) §2.1; R4-35).
8. **"The audit's read workload" was undefined.** Fixed in the spec, 9 December 2026 ([09](../09-tests.md) §2.1; [07](../07-database-worker.md) §6; R4-36). The owner confirms it as P1-Q4.
9. **The allow-list was written as patterns.** Fixed in the spec, 9 December 2026: real names, with a test over the facade as the authority ([appendix A](../appendix-a-database-methods.md) §1, §7.1; R4-37).
10. **Gateway figures "for health" before a health endpoint exists.** Fixed in the spec, 9 December 2026: phase 1 records them in the log and the benchmark output, and 2.8 shows them ([07](../07-database-worker.md) §3.5; [10](../10-delivery-plan.md) §1; R4-5).
11. **Per-folder coverage floors cannot go on Vitest's command line.** Fixed in the spec, 9 December 2026: checked from `coverage-final.json` ([10](../10-delivery-plan.md) §1; [08](../08-structure-and-tooling.md) §5; R4-28).
12. **Open: the `node:sqlite` importer lists are wrong.** [08](../08-structure-and-tooling.md) §2 says `server/src/lock.ts`, `server/src/seen-avatars.ts`, `server/src/shims/sqlite.ts` and `server/src/shims/sqlite-pacer.ts` import `node:sqlite`, and both it and [07](../07-database-worker.md) §4 count `sqlite-shim.test.ts` and the pacer's test among the test importers. Only `server/src/shims/sqlite.ts:23` imports it in `server/src`; in `server/test` the importers are the five files P1-01 names. The others mention it in comments only. Suggested fix: correct both lists; P1-01 and phase-0b's P0T-07 use the real ones.
13. **Open: two recommendations for P1-Q3.** [07](../07-database-worker.md) §2.2 recommends a shutdown error the log skips; [10](../10-delivery-plan.md) §8 recommends accepting one logged error per tick unless the noise shows. Suggested fix: one recommendation in both; this plan follows 07.
14. **Open, minor: the statement cache and 0.1a's patch.** [07](../07-database-worker.md) §2 "Prepared statements" names only statements with inlined values as having new text on each call. After `patches/security/parameterise-user-queries.patch`, `setFriendLogCurrentArray` and `getAllUserStats` have bound parameters and a text that varies with the list's length, so they enter the cache, one entry per length. The bounded LRU covers it (P1-03); the spec could say so, so nobody later restricts the cache to "statements with parameters" thinking that keeps varying texts out.
