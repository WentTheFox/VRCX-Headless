# 10. Delivery plan

Part of the [single-owner sync spec](README.md). This document gives the order of work, what each phase must pass, how to roll back, the effect on upstream merges, the risks, and the decisions.

## 1. Shape

```mermaid
flowchart LR
    P0["Phase 0<br/>guardrails, harness, live fixes"] --> P1["Phase 1<br/>database worker"]
    P1 --> P2["Phase 2<br/>sync channel, reliable RPC"]
    P2 --> P3["Phase 3<br/>commit gate"]
    P3 --> P4["Phase 4<br/>device channel"]
    P3 --> P5["Phase 5<br/>settings snapshot, documents"]
    P4 --> P5
    SEC["Security fixes<br/>tracked in issues/"] --> P3
    SEC --> P5
```

| Phase | Delivers | Release |
|---|---|---|
| 0 | Checks that fail a pull request, the test harness, three live fixes | PATCH |
| 1 | SQLite off the event loop; a reply is sent only once its data is stored | MINOR |
| 2 | One typed channel with resume and resync; writes that retry and apply once | MINOR |
| 3 | One committer for feed, friend log and notifications; live settings on the server | MINOR |
| 4 | Game-log lines and game state on the server | two MINOR releases |
| 5 | Settings in one request; documents | PATCH |

The system is consistent after every phase, so work can stop at any of them. Phase 1 removes the stalls. Phase 2 stops lost writes and fixes how clients reconnect. Phase 3 fixes duplicate rows, stale server settings and repeated automatic replies, and with phase 2 ends the Refresh burst. Phase 4 fixes game-log loss and gives the server real game state.

**Why the database worker comes first** (D10):

- Every guarantee in [03](03-guarantees.md) that says "once it is stored" needs the gateway to know when a call's statements have settled ([07](07-database-worker.md) §3). Built first, reliable RPC (phase 2) and device ingest (phase 4) are written once, on top of it, with no interim version.
- A write and its request record are one transaction from the first release that retries writes.
- The stalls it removes also make the server's own VRChat requests fail (AGENTS.md §3.7). A failed request is data the server should have captured with no client connected.
- It changes no wire format, so it ships and rolls back on its own.

The cost is that the first fixes users can see arrive two to three weeks later.

**Sizes** are S (under a day), M (one to three days) and L (about a week), for one person who knows the code. They add up to roughly sixteen working weeks. Treat that as an estimate with a wide margin, not a commitment.

Each numbered item is one branch and one pull request.

## 2. Phases

### Phase 0: guardrails and live fixes

No wire change.

| # | Change | Size |
|---|---|---|
| 0.1 | Wire `reconnector.onClose()` in `client-web/bootstrap.js`. One line and a test. | S |
| 0.2 | Define an inert `window.electron` in the server's globals. A test sets each desktop-toast value and checks `handleNotification` completes. | S |
| 0.3 | Set `PRAGMA synchronous=FULL` explicitly, with a test. It is the build's default today, so behaviour does not change. | S |
| 0.4 | Format fork paths in one formatting-only commit, then add the format check. | S |
| 0.5 | Type check for fork paths, after spike SP1. | M |
| 0.6 | Fork lint config, blocking. Fix what it finds; a dropped promise gets an `await` or an explicit `void`. | M |
| 0.7 | `server` as a workspace package and a lockfile install in the image, after spike SP5. One Node engine range. | M |
| 0.8 | knip and dependency-cruiser, report-only. actionlint and zizmor. | S |
| 0.9 | Test harness with the scratch-database guard. Scenarios S1 to S24 added as expected failures. | L |
| 0.10 | Upstream-function and loaded-module tests. | M |

**Accept:** every check in [08](08-structure-and-tooling.md) §5 runs in CI; the three fixes have tests; the scenario suite runs and reports the expected failures.

### Phase 1: database worker

No wire change.

| # | Change | Size |
|---|---|---|
| 1.1 | Writer worker and gateway behind `window.SQLite`, with transaction ownership. | L |
| 1.2 | Fork modules moved to the gateway. The `node:sqlite` import rule. | M |
| 1.3 | Pragma review. Maintenance methods run in the worker. Shutdown waits for the queue. | S |
| 1.4 | Settled statements: an RPC reply waits for every statement its call caused. One transaction per user write, after spike SP7. | M |
| 1.5 | Delete the pacer and its flush. | S |
| 1.6 | Read worker, only if the measurement in [07](07-database-worker.md) §6 calls for it. | M |

**Accept:** S13 passes. The audit's read workload keeps event-loop delay under 50 ms at the 99th percentile. A first friend-log reconciliation of 2,000 friends does not delay a pipeline frame by more than 100 ms. A client write whose statement fails gets an error, not "ok".

### Phase 2: sync channel and reliable RPC

| # | Change | Size |
|---|---|---|
| 2.1 | `shared/protocol`: message schemas, the RPC codec moved out of `server/src`, protocol version. | M |
| 2.2 | Sync hub: sequence, epoch, replay buffer, heartbeat, buffer limit, close codes. `/api/sync`. | M |
| 2.3 | `shared/link` with the browser transport and the `WebSocket` stand-in. The web client moves onto it. | L |
| 2.4 | Electron transport. The desktop renderer moves onto the link. | M |
| 2.5 | The two existing special frames become `config` and `observed` messages. Relay policy table and its test. | S |
| 2.6 | Resync procedure, after spike SP3. `/api/stream` and the three stream shims removed. | M |
| 2.7 | Request ids, retries and the request record ([04](04-sync-channel.md) §10), written in the same transaction as the write. | M |
| 2.8 | `/api/health`. | S |

**Accept:** S11, S12 and S19 to S22 pass. The resume, retry and codec properties pass. A one-hour soak with two clients and a server restart every five minutes writes no duplicate row, leaves no client stuck, and grows server memory by less than 20 MB.

### Phase 3: commit gate

Needs the RPC-target fix (§3).

| # | Change | Size |
|---|---|---|
| 3.1 | Database manifest, its test, and enforcement in the RPC target. Writers a log line can reach stay `user` until phase 4. | M |
| 3.2 | Commit gate, `row` and `changed` messages, client row router with the lookup hold. Client shims return the empty value for `event` methods. | L |
| 3.3 | REST observation and shared in-flight requests. The group-instance relay folds in. | M |
| 3.4 | `notification` relayed as derived. The temporary auto-accept list moves to the server. The server's toasts for automatic actions are relayed as `notice`. | M |
| 3.5 | Settings state to the server, after spike SP2. Every config write is published. | M |
| 3.6 | Delete `feed-dedup.js`, `onceForRow`, `group-instance-relay.js`. | S |

**Accept:** S1 to S6 and S14 to S16 pass. The single-committer property passes for pipeline and REST inputs.

### Phase 4: device channel

Two releases. The first adds everything and runs server ingest as a dry run. The second makes the server the committer.

| # | Change | Size | Release |
|---|---|---|---|
| 4.1 | `device` table, registry, session and cursor. `hello` and `events` endpoints. | M | A |
| 4.2 | Server ingest, after spike SP4, in dry-run mode ([09](09-tests.md) §5). | L | A |
| 4.3 | Native answer table. The server stops forwarding native calls. | M | A |
| 4.4 | Device reader and stored outbox, one per server ([06](06-device-channel.md) §5.6), after spike SP6. | L | A |
| 4.5 | The desktop loop runs Discord presence and the hourly VRChat settings backup. The server stops taking the backup ([06](06-device-channel.md) §7). | S | A |
| 4.6 | The switch: writers a log line can reach become `event`; the desktop shim forwards the crash-relaunch row; dry-run mode removed. | M | B |
| 4.7 | `/api/agent`, `agent.js` and the agent socket removed. The Current Instance publisher moves to the server. The clock shim reads the device registry. | M | B |

4.3 and 4.5 ship with 4.2. Once the server runs the game-log flow, its native calls must be inert, or the desktop would receive overlay updates twice; and once they are inert, the desktop must drive Discord itself.

**Accept, release A:** the dry run reports no unexplained difference for a week of real play.

**Accept, release B:** S7 to S10, S17, S18, S23 and S24 pass. The idempotent-ingest property passes. Joining a 40-player instance causes at most one upstream request per unknown player. The three manual checks in [09](09-tests.md) §7 are recorded.

### Phase 5: settings snapshot and documents

Needs the settings-target fix (§3).

| # | Change | Size |
|---|---|---|
| 5.1 | One RPC returns every settings key a client may read. The client shim answers reads from it and takes it again on resync. | M |
| 5.2 | AGENTS.md §1, §3.3, §4 and §6.2 rewritten for the new model. `docs/known-limitations.md` (its "one desktop agent at a time" entry becomes the seat rule) and the patch inventory updated. | M |
| 5.3 | README "What this fork adds": live Game Log in the browser, settings that apply at once, game-log data that survives a restart, saved changes that are confirmed. | S |
| 5.4 | Boundary and dead-code checks made blocking, if they are not already. | S |

## 3. Dependencies on the security fixes

Two parts must not ship before the privately tracked fixes they rely on.

- The manifest (3.1) replaces the open method lookup in the `db` target and is built on the RPC-target fix, not beside it.
- The settings snapshot (5.1) and every `config` message need the list of server-only keys from the settings-target fix.

Removing the agent channel (4.7) closes the replay finding by deletion.

## 4. Work this plan makes unnecessary

These audit items concern code the plan deletes. Work on them should stop.

- The feed duplicate filter: DB-2, REL-1.
- The agent replay: SEC-8.

These are closed by a phase and need no fix of their own.

| Item | Closed by |
|---|---|
| FORK-8, FORK-11, missing checks for shim drift and undeclared packages | phase 0 |
| REL-6, REL-8, REL-9, DB-9, stalls from database work | phase 1 |
| REL-10, unbounded client buffering | phase 2 |
| DB-7, a stale client overwrites a setting | phases 2 and 5 |

## 5. Release and rollback

- **Release.** Server and clients share a MINOR and are released together, as now. The web bundle ships with the server. A client on another protocol is refused with close code 4002 and asks the user to update.
- **Rollback.** Redeploy the previous server image. The database stays compatible in both directions: the new tables are additive, and the rows a newer server writes are ordinary upstream rows.
- **To check in phase 0:** whether the desktop updater offers the older build when the server goes back a MINOR. If it does not, a rollback needs a manual client downgrade, and the release notes must say so.
- **Before each MINOR** the start-up safety copy of the database is taken as now (`VRCX_DB_BACKUPS`).

## 6. Effect on upstream merges

The structure is chosen to keep porting from upstream cheap (D6, D7): new code lives only in fork paths, and what the fork needs from upstream is listed in one folder and checked by tests.

### 6.1 Upstream-owned files this plan edits

Each gets or extends a patch-inventory row.

| File | Edit |
|---|---|
| `src/plugins/interopApi.js` | Electron branch: `window.LogWatcher` is the device reader. Web and Electron branches install the link in place of the relay shims. |
| `src-electron/main.js`, `src-electron/preload.js` | The agent socket and stream relay are replaced by one sync relay, a device-event channel and the outbox file fallback if SP6 needs it. Net removal. |
| `src/stores/currentInstance.js` (fork-added) | A flag for which process publishes. |
| `src/shared/utils/tempAutoAccept.js` (fork-added) | Aliased on clients to a shim backed by the server. |
| `src/stores/vrcx.js` | The fork's early return in `tryAutoBackupVrcRegistry` also covers the server ([06](06-device-channel.md) §7). Extends an existing patch-inventory row. |

The plan also relies on fork patches already inside upstream files: the game log as a notification source (`handleGameLogNotification`, `recordNotificationDelivery`, `LogWatcher.GetNotificationLog`) and the friend-request import rule in `friendRelationshipCoordinator.js`. They are in the patch inventory. An upstream change to those files can conflict with them, as it can today, and the contract test ([08](08-structure-and-tooling.md) §3) checks them with upstream's own functions.

No upstream call site is edited. No new server alias is expected. The workspace package and `shared/` touch no upstream file: the workspace is declared in `pnpm-workspace.yaml`, which the fork added when it moved to pnpm. The fork's tools, scripts, configs and CI jobs go in fork-owned files ([08](08-structure-and-tooling.md) §7), so the root `package.json`, `.github/workflows/ci.yaml` and upstream's lint, format, type and test configs are not changed.

### 6.2 An upstream sync after this plan

1. Merge as AGENTS.md §6 describes. Conflicts stay where they are today.
2. Run the checks. A failing contract test names what upstream added and the one table to update. A port that only reads data or changes the UI fails none of them.

| Failing test | Upstream added | Update |
|---|---|---|
| Manifest | a database method | its class ([05](05-commit-gate.md) §1) |
| Relay policy | a pipeline event type | its policy ([05](05-commit-gate.md) §6) |
| REST observation | a call to `applyUser` or `applyCurrentUser` | its entry ([05](05-commit-gate.md) §5.2) |
| Game-log types | a game-log line type | processed or device-only ([06](06-device-channel.md) §4) |
| Native answers | a native call the server now reaches | its fixed answer ([06](06-device-channel.md) §7) |
| Relayed toasts | a reworded toast for an automatic action | its pattern ([05](05-commit-gate.md) §7) |
| Friend-log types | a new friend-log entry type | its rule ([appendix A](appendix-a-database-methods.md) §2) |
| Upstream functions, or the type check | a changed signature of a function the fork calls | the fork module that calls it ([08](08-structure-and-tooling.md) §3) |
| Loaded modules | a new import into the server's module graph, or a dependency bump | an alias or a declared package; or the same version in `server/package.json`, as today ([08](08-structure-and-tooling.md) §7.1) |

3. The boot test starts the server against a scratch database in CI, which replaces the manual boot in AGENTS.md §6.2.

Four items of the AGENTS.md §6.2 checklist become these tests: new or renamed `database.*` methods, new `handlePipeline` event types, new importers of `src/plugins/index.js` or `router.js`, and new npm dependencies in the server's closure.

### 6.3 What a sync can still break

One of the `if (row)` call sites in [02](02-model.md) §5 changing to add its entry before the write. It shows as a duplicate entry in a client's table and is covered by S1.

## 7. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | An upstream flow run on the server for device events has a side effect not found by reading. | Only row-producing types are processed. The native answer table is checked against the loaded modules. S14 counts requests. Spike SP4 and the dry run compare real rows. |
| R2 | The desktop's Game Log row now waits for the server. | Milliseconds on a local network. Measured in phase 4. If visible, the device reader adds the row locally and the pushed row replaces it by key. |
| R3 | Desktop and server both look up unknown players. | REST observation and shared requests ([05](05-commit-gate.md) §5), with a measured acceptance figure. |
| R4 | `$patch` on a settings store triggers something written for a UI. | Spike SP2, with a fallback. |
| R5 | The resync procedure drives upstream state in a way upstream does only at login. | Spike SP3. Fallback: reload the page. |
| R6 | The server's idea of the game session is wrong. | Close rules ([06](06-device-channel.md) §5.4), the session in health, S10, the manual checks. |
| R7 | A replica alerts for something the server did not record, or the reverse. | Accepted ([02](02-model.md) §2). Phase 3 counts pushed rows that had no matching local entry, to decide D2. |
| R8 | The stored outbox is unreliable in the Electron shell. | Spike SP6, with a file fallback. |
| R9 | The work overlaps audit fixes in flight. | Phase 0 lands first. §4 lists the fixes to stop. |
| R10 | A phase is half-deployed: new server, old desktop. | The updater holds clients to the server's MINOR. The server refuses another protocol. |
| R11 | The plan is large for one person. | Every phase is releasable on its own and leaves the system consistent. |
| R12 | A replay after days away looks up every unknown player it meets, as upstream's own start-up replay does (`src/coordinators/gameLogCoordinator.js:238-245`), but over more days: a burst of VRChat requests. | Measured in the dry run. If it is more than a few dozen requests, the server paces requests made while it processes replayed lines. |

## 8. Decisions

Five were taken on 8 December 2026. The rest have a recommendation and are open.

| # | Decision | Answer or recommendation | Status |
|---|---|---|---|
| D1 | Should the server process game-log lines itself, or should the desktop keep writing rows through a retry queue? | The server processes them. Only this way can every row be rebuilt from the log after a failure, and the server gets the game state it needs ([02](02-model.md) §7). | decided |
| D5 | After a gap of more than a minute, should a client catch up quietly or replay alerts for what it missed? | Catch up quietly. The Feed and Game Log show everything. | decided |
| D6 | TypeScript for new fork modules? | Yes, erasable syntax only. Fork paths only, so no merge surface; and where upstream declares types, the check turns a changed upstream signature into a failure at the next sync. | decided |
| D7 | Make `server` a workspace package and add `shared/`? | Yes, if spike SP5 shows one copy of each shared package ([08](08-structure-and-tooling.md) §7.1). Neither touches an upstream-owned file (§6.1). | decided |
| D10 | Build the database worker first? | Yes, as phase 1 (§1). | decided |
| D2 | Should alerts be tied to committed rows as well? | No. Revisit with the figure from R7. | open |
| D3 | Build the read worker? | Only on the measurement in [07](07-database-worker.md) §6. | open |
| D4 | What does "session-only" mean for the temporary auto-accept list once the server owns it? | Today it survives an app restart or update but not a system restart ([05](05-commit-gate.md) §7). Proposal: the server keeps it across its own restarts and updates, and it ends 12 hours after it was turned on. Ending it at a server restart would drop it at every redeploy, which today's app restart does not. | open |
| D8 | Playwright in CI? | Yes. Locally it stays optional. | open |
| D9 | The old-print clean-up still runs in every process. | Accept, as the one listed exception. | open |
| D11 | When is this folder committed? | When the agent replay is fixed or removed, or with [01](01-problems.md) §5 taken out. | open |
