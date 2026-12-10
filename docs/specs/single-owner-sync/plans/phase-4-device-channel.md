# Phase 4 plan: device channel

Implementation plan for phase 4 of the [single-owner sync spec](../README.md). Phase 4 gives the server the desktop's game-log lines and game state over an ordered, acknowledged channel ([06](../06-device-channel.md)). Release A adds the device table, the endpoints, server ingest as a dry run, the inert native answers, the desktop's own Discord presence and settings backup, and the device reader with its stored outbox. The owner then plays through the dry-run checklist ([09 §5](../09-tests.md)). Release B makes the server the committer of game-log rows, removes the agent channel, and moves the Current Instance publisher and the activity clock to the server. The spec says what and why; this file says how, one pull request at a time.

- **Spec tasks:** 4.1 to 4.7 ([10 §2, phase 4](../10-delivery-plan.md)), the dry run ([09 §5](../09-tests.md)), and the release-candidate check S28.
- **Prerequisites** (all merged before P4-01 starts, unless a PR below says otherwise):
  - phase-0a: the 0.4 PR (`revoked_session`; `/api/session/refresh` reads only the `Authorization` header, [13 §4.7](../13-access-control.md)). P4-02 relies on it and checks it again ([13 §4.8](../13-access-control.md)).
  - phase-0b: the 0.11c PR (scripted device, fake `LogWatcher`, the .NET `LogWatcher` test in `tests/dotnet/VRCX.Tests`, anonymised log fixtures, scenarios S7 to S33 as `test.fails`); the 0.12 PR (contract-test helpers that parse upstream source and fail closed); the 0.8 PR (`server/src/upstream/` facades); the 0.14 PR (release planner classes `client-desktop/device/**` as MINOR). The recorded results of SP4 (0.13), SP6 and SP8 (0.16). If SP4 failed, D12's fallback applies and this plan stops at P4-04 (§4).
  - phase-1: the writer worker and gateway in `server/src/db/` with settled statements, scopes and interactive priority ([07 §3](../07-database-worker.md)); fork-table creation lives there.
  - phase-2: `shared/protocol` (2.1) for the device schemas; the Electron transport and the rewritten preload entries (2.4); `/api/health` (2.8); the hub's `changed` message (2.2, 3.2).
  - phase-3: the manifest (3.1), the server commit gate with its caller context ([05 §3.1](../05-commit-gate.md)), the row router that pushes server rows to clients (3.2), REST observation and shared in-flight requests (3.3, [05 §5.3](../05-commit-gate.md)).
- **Release kinds:** every PR that touches `server/src/**`, `vrcx`/`patches/` or `client-desktop/device/**` is a MINOR (`server/scripts/release-plan.ts`, `classifyFile`, `:127-137`, plus 0.14's classes). Release A is one MINOR cut after P4-08; release B is one MINOR cut after P4-12. P4-13 is docs only and produces no release ([docs/release.md](../../../release.md)).

Paths: `server/src/http-server.ts`, `server/src/globals.ts` and the other flat `server/src/*.ts` files are named as they are on `main` today. Earlier phases may have moved them into the folders of [08 §1](../08-structure-and-tooling.md) (`http/`, `host/`, `db/`); use the moved path. New phase-4 code goes in `server/src/device/`, `server/src/ingest/` and `client-desktop/device/`, as 08 §1 says.

**Standard checks** (every PR's "Done when" starts with these): `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`, `pnpm run test:server`, `pnpm test`, `node scripts/check-upstream-format.mts`, `pnpm run vrcx:check`, `node scripts/coverage.mts --base=main` (folder floors of [08 §5](../08-structure-and-tooling.md)), the `integration` workflow's pull-request set green, and the server boot (`VRCX_DATABASE=<tmp> pnpm run server -- migrate --create`, then `serve` until `Serving on`, AGENTS.md §6.2). A PR that changes `vrcx/` also runs `pnpm run vrcx:export` and commits `patches/`.

## 1. Pull requests

### Release A

#### P4-01 Device tables, API-row recording and the unseen-device cursor

Spec: 4.1 (storage half). Depends on: phase-1 gateway, phase-3 server commit gate, SP8's record.

**Changes**

- `server/src/device/tables.ts` (new): `ensureDeviceTables(gateway)` creates, with `CREATE TABLE IF NOT EXISTS` as `server/src/cookies.ts:96` does for `cookies`:
  - `device`: `id TEXT PRIMARY KEY`, `name`, `platform`, `last_contact`, `stream`, `last_n`, `next_n`, the cursor columns, `replay_context TEXT` (JSON: location, file, player list), `session_open INTEGER`, `session_minor TEXT` ([appendix B §4](../appendix-b-schemas.md)). The cursor columns follow SP8's record: with the timestamp cursor, `cursor_second TEXT` and `cursor_hashes TEXT` (JSON object, hash to count, capped at 1,000 entries); with the position cursor, `cursor_positions TEXT` (JSON object, file to byte position) and `cursor_second` kept for the unseen-device rule.
  - `device_dead_letter` and `device_api_location` (`id`, `created_at`, `kind` in `apiLocation`/`serverClose`), as appendix B §4 gives them.
  - Called from wherever phase 1 creates the fork tables (`server/src/db/`), at `serve` and `migrate`.
- `server/src/device/store.ts` (new): typed reads and writes of the three tables through the gateway: `getDevice`, `putDevice` (one statement, written after the line's rows settle, [07 §7](../07-database-worker.md)), `listDevices`, `forgetDevice`, `addDeadLetter`, `recordApiRow`, `pruneDeviceTables(now)` (dead letters over 30 days; `device_api_location` rows over 24 hours whose `created_at` is not newer than any known device's cursor; `serverClose` rows after 24 hours, [06 §5.8](../06-device-channel.md)). Pruning runs hourly from the server's own timer, as a background scope.
- `server/src/device/cursor-query.ts` (new): `newestDeviceLogRowAt(gateway)`. A copy of `getLastDateGameLogDatabase` (`vrcx/src/services/database/gameLog.js:1134-1164`): for each of the six tables, `created_at` of the highest `id` whose `id` is not in `device_api_location` (for `gamelog_location` and `gamelog_join_leave`, the only tables the server stamps), then the latest. `unseenDeviceCursor(now)` returns `max(now − 24 h, that)` ([06 §2.1](../06-device-channel.md)). The header comment names the source lines; P4-05's drift test covers them.
- The phase-3 server commit gate (`server/src/commit/`, [05 §3.1](../05-commit-gate.md)): after a `database.addGamelogLocationToDatabase` call that runs as the server caller (`currentCaller() === SERVER_CALLER`, `server/src/rpc-caller.ts`) and outside an ingest context (`server/src/ingest/context.ts`, new here as an empty `AsyncLocalStorage` that P4-05 fills), record the returned row's id and `created_at` with kind `apiLocation`, in the same scope. Today every such row comes from `runSetCurrentUserLocationFlow` (`vrcx/src/coordinators/locationCoordinator.js:90-118`); a desktop's rows arrive as an RPC caller and are not recorded.
- `scripts/coverage.mts`: an 80% lines and branches floor for `server/src/device/**` ([10 §1](../10-delivery-plan.md), "coverage floors follow the folders").

**Tests**

- `server/test/device/tables.test.ts` (new): the tables are created idempotently; `putDevice` round-trips every column; pruning keeps an `apiLocation` id while a device's cursor is older than its row and drops it once both rules pass; `serverClose` follows 24 hours only.
- `server/test/device/cursor-query.test.ts` (new): the newest row is chosen by `id`, not by time, as upstream does; rows listed in `device_api_location` are skipped; the 24-hour floor applies; an empty database gives `now − 24 h`.
- `server/test/commit-gate-api-rows.test.ts` (new, beside phase 3's gate tests): a server-caller location write is recorded once; an RPC-client write and a write inside an ingest context are not.

**Docs**

- AGENTS.md §6.3: add `device`, `device_dead_letter` and `device_api_location` to the server-created tables in the expected schema differences.
- Header comments of the three new files.

**Release / rollout:** MINOR, part of release A. Additive tables; an older server ignores them. Rollback: redeploy the previous image.

**Done when:** standard checks; `pnpm run server -- tables --db=<copy>` on a copy of the owner's database lists the three tables with plausible `device_api_location` counts after a day of running.

#### P4-02 Device endpoints, registry, seat and release seat

Spec: 4.1 (endpoints half), [06 §2, §5.4, §5.5](../06-device-channel.md), [13 §4.8](../13-access-control.md). Depends on: P4-01, phase-0a 0.4, phase-2 2.1 and 2.8.

**Changes**

- `shared/protocol/device.ts` (new): `DeviceEvent`, `DeviceHello`, `DeviceHelloReply`, `DeviceBatch`, `DeviceBatchReply`, `ReleaseSeat`, `ReleaseSeatReply`, `ForgetDevice`, `ForgetDeviceReply`, as [appendix B §2](../appendix-b-schemas.md) gives them. `DeviceBatch.events` max stays 1,000, the server's limit; the reader sends at most 500 (appendix B §2 says why). Re-export from the `shared/protocol` index; bump the protocol version (0.14).
- `server/src/http-auth.ts`: `readBearerToken(req)` (new export), which reads only `Authorization: Bearer`. Leave `readSessionToken` (`:242-248`) as it is for the other routes. `/api/session/refresh` (`server/src/http-server.ts:949-957`) is already header-only from phase-0a's 0.4 PR ([13 §4.7](../13-access-control.md)); if it took its own helper, reuse it here instead of adding a second.
- `server/src/device/routes.ts` (new): `handleDeviceRoute(req, res, url, deps)` for the four routes of [06 §2](../06-device-channel.md): `POST /api/device/hello`, `POST /api/device/events`, `POST /api/device/release-seat` and `POST /api/device/forget`. Order: a request with a session cookie and no `Authorization` header gets 403 before the body is read; then `validateSession(handle, readBearerToken(req))` or 401; then the body, parsed with the `shared/protocol` schema, or 400. Called from `handleRequest` in `server/src/http-server.ts` (line ~743) before the `/api/rpc` branch. `forget` follows the release-seat rule (decision P4-Q2, recommended): forgetting the seat holder first closes its session as "release seat" does, then deletes its `device` row; it answers `forgotten: false` for an unknown device ([06 §5.5](../06-device-channel.md)).
- `server/src/device/registry.ts` (new): the in-memory registry over the `device` rows. `hello(body)`: caps (16 devices, a new one beyond refused with 409; [06 §5.5](../06-device-channel.md)), records name, platform and last contact, returns `{seat, cursor, lastN, nextN}`. `cursor` is the stored cursor, or `unseenDeviceCursor()` for an unseen device or unknown stream. `nextN = max(next_n, last_n + 1)`. _As built:_ a known device on a new stream keeps its stored cursor, which marks what the server has stored, as [06 §2.2](../06-device-channel.md) has the reader ask for after `restart`; only a device with no stored cursor gets `unseenDeviceCursor()`.
- `server/src/device/stream-queue.ts` (new): one promise chain per `(deviceId, stream)`. `hello` and `events` for the same stream wait for the request in progress, then answer from the `lastN` it left ([06 §2.2](../06-device-channel.md)). `events`: unknown stream or `first > lastN + 1` answers `{restart: true}`; `first ≤ lastN` skips the processed prefix; numbers that do not follow one another give 400. Each remaining event is handed to an `EventSink` (`server/src/device/sink.ts`, new interface). This PR's sink records `state` events in the registry (`gameRunning`, `steamVRRunning`, `at`) and acknowledges `log` and `notification-log` events without processing them or moving the cursor; no client sends events until P4-07, and P4-05 replaces the sink.
- `server/src/device/seat.ts` (new): seat holder, the wait queue (8 places, first come first served), and the `wait: true` reply while another device's session is open. In release A a session is "open" in the registry only ([10 §2](../10-delivery-plan.md), release A table). `releaseSeat(deviceId)` closes the registry session at the server's time.
- Readiness: device requests answer 503 with `Retry-After: 5` until `serve` has restored the stores (after `restoreSession`, `server/src/cli.ts:776`, and before `markReady()` at `:797`). P4-09 extends this to "after the rebuild" ([06 §5.3](../06-device-channel.md) step 3).
- `/api/health` (2.8's handler, which ships an empty device section, [10 §2](../10-delivery-plan.md) item 4.1): the `devices` section is filled: each device's id, name, platform, last contact, stream, `lastN`, cursor, session state, which one holds the seat, the wait queue, dead-letter counts per kind with the newest error (filled from P4-05). A browser sees it but cannot act on it.
- `overlay/src/components/HeadlessServerStatus.vue`: show the seat holder from `/api/health` and a "Release seat" button on the desktop only, calling the preload entry P4-07 adds; until P4-07 the button is hidden. Strings in `overlay/src/localization/fork/en.json`.

**Tests**

- `server/test/device/routes-auth.test.ts` (new): each of the four routes with a valid cookie session and no header gets 403 and the body is not read; with a bearer token for the same session they are accepted; `/api/session/refresh` with only a cookie is refused again here ([13 §4.8](../13-access-control.md), [09 §2.2](../09-tests.md), "Device endpoints").
- `server/test/device/forget.test.ts` (new): forgetting the seat holder closes its session first and frees the seat; an unknown device answers `forgotten: false`; a forgotten device's next `hello` is an unseen device.
- `server/test/device/stream-queue.test.ts` (new): a batch that arrives while the stream is busy waits and answers from the new `lastN`; an overlap is acknowledged with the processed prefix skipped, not `restart`; a gap and an unknown stream answer `restart`; non-consecutive numbers give 400.
- `server/test/device/registry.test.ts` (new): `nextN ≥ lastN + 1`; the 17th device is refused; the unseen-device cursor is used for an unknown stream.
- `server/test/device/seat.test.ts` (new): a second device gets `wait: true` while the first holds the seat; waiting devices are served in order; release seat frees the seat; a browser session cannot release it.
- `overlay/src/components/__tests__/HeadlessServerStatus.test.js`: the seat line renders; the button is absent in a web build.

**Docs**

- AGENTS.md §1 ownership table: a row "Device channel (`/api/device/*`), bearer-only" under the desktop client.
- `server/README.md`: the four routes, the bearer-only rule, the caps.
- `docs/known-limitations.md`: "One desktop agent at a time" gains "the device channel follows one seat at a time; a second desktop's events wait" (the agent line itself goes in P4-12).

**Release / rollout:** MINOR, release A. No client uses the routes yet. Rollback: redeploy.

**Done when:** standard checks; `curl` against a local `serve` with a cookie gets 403 on each of the four routes, with a bearer token gets a `hello` reply.

#### P4-03 Native answer table

Spec: 4.3 (table half), [06 §7](../06-device-channel.md). Depends on: phase-0b 0.12. Can run in parallel with P4-01 and P4-02.

**Changes**

- `server/src/host/native-answers.ts` (new; `server/src/` until phase 1 or 2 creates `host/`): `NATIVE_ANSWERS: Record<'AppApi' | 'LogWatcher' | 'Discord' | 'AssetBundleManager', Record<string, () => unknown>>`, one fixed answer per method. Notable entries: `AppApi.VrcClosedGracefully → true` (so `runCheckIfGameCrashedFlow`, `vrcx/src/coordinators/gameCoordinator.js:158-223`, and `waitForGracefulClose`, `overlay/src/shared/utils/waitForGracefulClose.js:22`, end at once); `AppApi.IsGameRunning`/`IsSteamVRRunning → false`; `AppApi.HasVRChatRegistryFolder → false`; `AppApi.GetVersion → VERSION`; `LogWatcher.Get → []`; `LogWatcher.GetLogLines → []`; `LogWatcher.GetNotificationLog → []`; every setter (`Discord.SetAssets`, `SetActive`, overlay and notification calls) `→ undefined`. Each entry has a one-line reason.
- `server/src/globals.ts`: `createAgentAwarePolyfill` (`:347`) answers from `NATIVE_ANSWERS` instead of the logged no-op when no agent is attached; a method missing from the table throws `Error('native method not in the answer table: …')` in tests and logs once at `warn` in production. Forwarding while an agent is attached is unchanged in this PR.

**Tests**

- `server/test/native-answers.test.ts` (new): the contract test of [09 §3](../09-tests.md), "Native answers", server half. It parses the server's loaded module closure (0.12's loaded-modules helper) for `AppApi.<name>`, `LogWatcher.<name>`, `Discord.<name>`, `AssetBundleManager.<name>` member calls, follows aliases through local variables, and fails on a name the table does not list; it fails closed on an empty scan. If 0.12 did not build the web-bundle half (`client-web/shims/app-api.ts` against the built bundle), add it here.
- `server/test/globals.test.ts`: with no agent, `AppApi.VrcClosedGracefully()` resolves `true`; an unlisted method logs once.

**Docs:** AGENTS.md §3.7 row for `AppApi`, `LogWatcher`, `Discord`, `AssetBundleManager`: "answers from `native-answers.ts` when no agent is attached". AGENTS.md §6.2: the checklist item "New `AppApi` methods used from stores/views?" names the new test.

**Release / rollout:** MINOR, release A. Behaviour with an agent attached is unchanged. Rollback: redeploy.

**Done when:** standard checks; the scan lists every name it found in the PR description.

#### P4-04 Server native calls inert; the desktop drives Discord and the settings backup

Spec: 4.3 (rest), 4.5, [06 §7, §8](../06-device-channel.md). Depends on: P4-03. Must merge before P4-05 ([10 §2](../10-delivery-plan.md): "4.3 and 4.5 ship with 4.2").

One PR, because stopping the forwarding without the desktop taking Discord over would drop presence, and the reverse would have two writers of one Discord object.

**Changes**

- `server/src/globals.ts`: `createAgentAwarePolyfill` always answers from `NATIVE_ANSWERS`; the forwarding branch and `REPLAYED_AGENT_METHODS` (`:318`) are deleted. `desktopAgent` stays only for `getPresenceHorizon()` (`server/src/shims/clock.ts`) until P4-12.
- `vrcx/` patch `patches/other-features/automatic-vrchat-settings-backup.patch` (amend; `pnpm run vrcx:which src/stores/vrcx.js` lists only it):
  - `tryAutoBackupVrcRegistry` (`vrcx/src/stores/vrcx.js:773`): `if (WEB)` becomes `if (!LINUX && !WINDOWS)`, so the server and the browser return at once.
  - `backupVrcRegistry` (`:657`) returns `true` only when it stored the backup (`false` on the two early returns at `:666-668` and `:693-702`); `tryAutoBackupVrcRegistry` awaits it and moves `VRCX_VRChatRegistryLastBackupDate` only on `true`.
  - Rewrite the patch message to the new intent: backups are taken by the desktop that has the registry and stored in the shared settings; the server never takes one; the date moves only after a stored backup; why it cannot be an alias (the function is a closure inside the store's setup). If the owner accepts the start-up path as [06 §7](../06-device-channel.md) recommends (§4, open question 6), the message also says that `checkAutoBackupRestoreVrcRegistry` (`vrcx/src/stores/vrcx.js:707-729`, called from `vrcx/src/App.vue:87`) still takes a due backup at start on a Linux host without the seat-or-24-hours condition, and why that is safe: the registry-folder check and `isAutoVrcBackupDue` (`vrcx.js:779`) still apply.
- `client-desktop/shims/update-loop.ts` (`localMachineLoop`, `:46`): every 3 s, `if (discordPresenceSettingsStore.discordActive) discordPresenceSettingsStore.updateDiscord()` (as `vrcx/src/stores/updateLoop.js:107-112`); every hour, `maybeAutoBackup()`.
- `client-desktop/device/backup-gate.ts` (new): `maybeAutoBackup()` calls `vrcxStore.tryAutoBackupVrcRegistry()` only when `AppApi.HasVRChatRegistryFolder()` is true and the game ran on this device in the last 24 hours. The loop's existing `AppApi.IsGameRunning()` poll stores `VRCX_lastGameRunningAt` in `VRCXStorage` (machine-local). P4-08 adds "or holds the seat".

**Tests**

- `overlay/src/stores/__tests__/vrcx.fork.test.js` (new): with `LINUX` and `WINDOWS` false, `tryAutoBackupVrcRegistry` does nothing and moves no date; with `LINUX` true and a backup refused (`canAddVrcBackup` false) the date does not move; with a stored backup it moves.
- `server/test/update-loop-desktop.test.ts` (new): Discord is updated every three ticks when active and never when not; the backup gate refuses without the registry folder and without recent play.
- `server/test/globals.test.ts`: no native call is forwarded even with an agent attached; delete `REPLAYED_AGENT_METHODS` cases from `server/test/agent.test.ts`.
- S25 turns from `test.fails` to an ordinary test.

**Docs**

- README "What this fork adds": "Automatic VRChat settings backup, stored server-side" becomes "taken by the desktop that has VRChat's settings, stored on the server and shared"; the Electron client bullet already names Discord.
- AGENTS.md §1 ownership table: Discord RPC and registry backup "driven by the desktop itself"; §3.7 `AppApi` row: "fixed answers from `native-answers.ts`; nothing is forwarded".
- [09 §7](../09-tests.md)'s manual checks for a PC without VRChat are recorded in P4-13.

**Release / rollout:** MINOR, release A. The release notes say: Discord presence and the hourly VRChat settings backup now need the desktop client running, which Discord already did. Rollback: redeploy; the desktop must be downgraded by hand ([10 §5](../10-delivery-plan.md)).

**Done when:** standard checks; by hand on a desktop with Discord: presence shows the game-log location; with the server and desktop both running for an hour, one backup is stored.

#### P4-05 Device ingest, dry run

Spec: 4.2 (ingest half), [06 §4, §4.1](../06-device-channel.md), [09 §5](../09-tests.md). Depends on: P4-02, P4-04, phase-3 3.3.

**Changes**

- `server/src/ingest/context.ts` (filled in): `runInIngestContext({deviceId, stream, n, replay, dryRun}, fn)` and `currentIngest()` over `AsyncLocalStorage`. The gateway tags these scopes interactive ([07 §3.4](../07-database-worker.md)).
- `server/src/ingest/types.ts` (new): `PROCESSED_TYPES` and `DEVICE_ONLY_TYPES` exactly as [06 §4](../06-device-channel.md) lists them. Shared with the reader: put the two lists in `shared/protocol/game-log-types.ts` ([08 §1](../08-structure-and-tooling.md) names the type classes as protocol) and re-export here.
- `server/src/ingest/location-rule.ts` (new): the copy of `processGameLogEvent` (`vrcx/src/coordinators/gameLogCoordinator.js:505-519`) and `updateGameLog` (`:534-548`) location logic, with the source lines in its header.
- `server/src/ingest/device-ingest.ts` (new), the `EventSink` P4-02 declared. One serial queue per device. For each `log` event: drop a replayed line older than the cursor second or already in its hash multiset (or, with SP8's position cursor, at or before the file's position); drop a device-only type (`vrc-quit` is read here, not passed on, [06 §4](../06-device-channel.md)); parse with `gameLogService.parseRawGameLog` (facade from 0.8, `vrcx/src/services/gameLog.js:4`); run `addGameLogEntry(line, location)` (`gameLogCoordinator.js:134`) inside `runInIngestContext`; await the scope's settled statements ([07 §3.3](../07-database-worker.md)); then `putDevice` with the new `lastN`, cursor and replay context. `state` events update the registry and move `n`. `notification-log` events and `notification` lines move `n` and are not processed in release A (the desktop writes them, [10 §2](../10-delivery-plan.md) release A table). A batch that would take the cursor second's hash list past 1,000 entries is refused and the fault shows in health ([06 §5.5](../06-device-channel.md), "Caps").
- Replay context ([06 §5.7](../06-device-channel.md)): `server/src/ingest/replay-context.ts` (new). In release A every line is processed with the server's `isGameRunning` false, so every line runs in the replay context: save `locationStore.lastLocation`, install the device's context with `setLastLocation`, run the line, copy the result back, restore the shared value. "Clear without writing" sets the empty location directly.
- Pipeline frame hold: `installWebSocketUserAgentPolyfill` (`server/src/globals.ts:157`) gains `holdIncomingFrames()`/`releaseIncomingFrames()`; the wrapper queues `message` events in order while held. Ingest holds frames for the duration of each line processed with no session open.
- Unknown-player lookups: `server/src/ingest/lookup-budget.ts` (new). The server's request layer (`server/src/shims/webapi.ts`, or `webapi-init.ts` where the request is built) answers a `users/{id}` or public-profile `GET` made in an ingest context with `replay: true` by a local failure with the text `skipped: replayed line`, without a request. Live lines share a per-minute budget (proposed 30, `VRCX_INGEST_LOOKUPS_PER_MINUTE`) and a known-missing cache (404s, proposed 24 hours, `VRCX_INGEST_MISSING_USER_HOURS`), the names and defaults of [06 §13](../06-device-channel.md) (decision P4-Q3).
- Failures ([03 §4.1](../03-guarantees.md), [06 §4](../06-device-channel.md)): a line that throws goes to `device_dead_letter` with kind `threw`, is counted, acknowledged, and the replay context is restored from the stored cursor row. A storage failure is retried up to five times (1 s to 30 s back-off), restarting the replay at the failed line from the stored context; then kind `storage`. Ingest stops, acknowledging nothing, only if the dead-letter insert fails.
- Dry run: `server/src/ingest/dry-run.ts` (new).
  - **Capture.** In an ingest context with `dryRun: true`, the server commit gate intercepts the game-log writers (`addGamelogLocationToDatabase`, `addGamelogJoinLeaveToDatabase`, `addGamelogJoinLeaveBulk`, `addGamelogPortalSpawnToDatabase`, `addGamelogVideoPlayToDatabase`, `addGamelogResourceLoadToDatabase`, `addGamelogEventToDatabase`, `addGamelogExternalToDatabase`, `updateGamelogLocationTimeToDatabase`, `addAvatarTimeSpent`; the exact list is appendix A's "writers a log line can reach") and returns a row shaped as upstream's write returns it, with `rowId: 0`, without a statement. As a backstop the gateway refuses any other write statement in a dry-run ingest scope and logs it (this catches `configRepository.setBool('isGameNoVR', …)`, `gameLogCoordinator.js:415`, `:420`, and `VRCX_hideYoutubeBotErrorPrompt`, `:469`: the release A table's "config writes from device lines" row, [10 §2](../10-delivery-plan.md)).
  - **Compare.** The gate also taps the desktop's RPC calls of the same methods (caller `client:*`). Both sides are keyed by the table's unique key (`vrcx/src/services/database/index.js:168-201`) and held for a settle window (proposed 2 minutes, or the session's close). A key on one side only, or with different columns, is logged at `warn` as `ingest dry-run difference` with the line, file, `n` and both rows. "Left" rows at the close of a past session that the desktop did not write are classified `explained` ([06 §5.7](../06-device-channel.md)). Counters (`matched`, `serverOnly`, `desktopOnly`, `differs`, `explained`) go into `/api/health`'s `devices.dryRun`. They are in memory only (decision P4-Q4, recommended); at shutdown, comparisons still inside their settle window are logged as unsettled with their keys and not counted as differences ([06 §4.1](../06-device-channel.md), "Across a restart").
- Contract tests from 0.12's helpers: `server/test/contract/game-log-types.test.ts` (new) reads the `case` labels of `addGameLogEntry` and fails on a label in neither list; `server/test/contract/ingest-location.test.ts` (new) hashes the parsed source of `processGameLogEvent` and `updateGameLog` and of `getLastDateGameLogDatabase` (P4-01's copy) against stored hashes.
- `scripts/coverage.mts`: 80% floor for `server/src/ingest/**` if phase 3 did not already set it.

**Tests**

- `server/test/ingest/device-ingest.test.ts` (new): a line is acknowledged only after its statements settle; a replayed line older than the cursor, or in the cursor second with a known hash, is dropped; two identical lines in one second are each processed once (multiset); a `state` event moves `n` and not the cursor; "game log disabled" acknowledges and moves the cursor.
- `server/test/ingest/failures.test.ts` (new): a throwing line is dead-lettered as `threw`, counted and acknowledged, and the next line is processed from the restored context; an insert that always fails is retried five times, then dead-lettered as `storage`; a failing dead-letter insert stops ingest ([09 §2.2](../09-tests.md), "Ingest and session").
- `server/test/ingest/replay-context.test.ts` (new): a `user-location` frame during an idle replay line is held and applied after it, and changes neither the replay's location nor its player list.
- `server/test/ingest/lookups.test.ts` (new): a skipped fetch for a replayed line makes no request to the fake and raises no unhandled rejection; the budget and the known-missing cache bound live lookups.
- `server/test/ingest/dry-run.test.ts` (new): no game-log statement reaches the database in dry-run; matching desktop writes count as `matched`; a missing one is logged with its line; a config write inside the scope is refused and logged.
- S33 turns into an ordinary test.

**Docs**

- AGENTS.md §4 seam table: a row "Game-log lines | `src/coordinators/gameLogCoordinator.js` (`addGameLogEntry`) | `server/src/ingest/device-ingest.ts`, dry run in release A | n/a | the device reader (P4-08)".
- AGENTS.md §6.2: the "Ingest location" and "Game-log types" contract tests replace a manual read; re-run SP4 (0.13) when they fail.
- `server/README.md`: `VRCX_INGEST_LOOKUPS_PER_MINUTE`; how to read the dry-run counters in `/api/health` and the `ingest dry-run difference` log lines.

**Release / rollout:** MINOR, release A. Nothing is written to game-log tables. Rollback: redeploy.

**Done when:** standard checks; SP4's script (0.13) re-run through this module's entry point instead of its own harness gives the same classification as SP4's record.

#### P4-06 Session tracking and past sessions in a replay

Spec: 4.2 (session half), [06 §5](../06-device-channel.md). Depends on: P4-05.

**Changes**

- `server/src/device/session.ts` (new): the state machine of [06 §5](../06-device-channel.md) (Idle, Running, Detached), stored in `device.session_open` with `session_minor = readForkMinorVersion(...)` (`server/src/globals.ts:66`). Opens on an `initial` state event, a game-start state event, or, as the backstop, a keep-alive with `gameRunning: true` after a `hello` reporting it, if the seat is free. Detaches after 60 s without contact. A change of `file` among replayed lines of a running or detached session closes it ([06 §5.2](../06-device-channel.md)).
- Close rules ([06 §5.4](../06-device-channel.md)), `server/src/device/close-rules.ts` (new), checked on each pipeline user update and every 30 s: rule 1 (VRChat shows the account offline and the device unreachable 60 s), rule 3 (another device reports its game running; stamped with that device's `at`), rule 4 (`userStore.currentUser.presence.platform` is `android` or `ios` for N minutes), rule 5 (attached seat holder reports running while VRChat shows offline for N minutes). N is `VRCX_SESSION_CLOSE_MINUTES`, default 10.
- Past sessions in a replay ([06 §5.7](../06-device-channel.md)): in `server/src/ingest/replay-context.ts`, a replayed `location` line runs `runLastLocationResetFlow(dt)` for the previous location in the context, then the new location; the context's play closes at `vrc-quit`, a change of `file`, or the end of the replay when the `initial` event reports the game stopped. A live `state` stop event also closes the context's play, stamped `at` (§5, discrepancy 3).
- Seeding at session open ([06 §5.1.1](../06-device-channel.md)): `server/src/device/seed.ts` (new) decides between rule 1 (the replay context's current file) and rule 2 (database, through the rebuild of P4-09) and records the decision. In release A it is computed and logged, not applied: the server's `isGameRunning` is not set ([10 §2](../10-delivery-plan.md), release A table).
- `server/src/device/registry.ts`: the registry reports the session's state and seat to `/api/health`.

**Tests**

- `server/test/device/session.test.ts` (new): each transition of 06 §5's diagram; the backstop opens only at a keep-alive; the stored flag from another MINOR is ignored at boot.
- `server/test/device/close-rules.test.ts` (new): each rule with the fake's presence and offline states; rule 3 is stamped with the other device's `at`; a world change while cut off closes nothing.
- `server/test/ingest/past-sessions.test.ts` (new): a replay over two files closes the first at its last line; `vrc-quit` closes; "left" rows are stamped with the closing line's time; without a location, the close clears without writing.
- `server/test/device/seed.test.ts` (new): rule 1 is chosen for the current file without a `vrc-quit`; an earlier play's location gives "nothing".

**Docs:** `server/README.md`: `VRCX_SESSION_CLOSE_MINUTES`. `docs/known-limitations.md`: the limits of [06 §11](../06-device-channel.md) that apply from release B, under a "Game log from the desktop (release B)" heading, added in P4-10.

**Release / rollout:** MINOR, release A. Registry only; no upstream flag changes. Rollback: redeploy.

**Done when:** standard checks.

#### P4-07 Outbox and sender (desktop)

Spec: 4.4 (outbox half), [06 §2.2, §3](../06-device-channel.md). Depends on: P4-02, SP6's record ([decision 0012](../../../decisions/0012-desktop-outbox-storage.md), accepted: the file outbox), phase-2 2.4. Can run in parallel with P4-05 and P4-06.

**Changes**

- `client-desktop/device/outbox.ts` (new): the stored outbox, one per server URL ([06 §5.6](../06-device-channel.md)), in append-only files through the main process, as the owner decided on 10 December 2026 ([decision 0012](../../../decisions/0012-desktop-outbox-storage.md)): one folder per server under VRCX's data folder (`getVRCXPath()`: `%APPDATA%\VRCX` on Windows, `~/.config/VRCX` on Linux), numbered segment files, one event per line with a checksum; non-replayable events fsynced before `append` resolves, replayable lines in batches about every 500 ms; a segment deleted whole once acknowledged, never rewritten; a torn or bad-checksum last line dropped on open. `overlay/src-electron/serverConnection.js` gains `vrcx-outbox-append`/`-read`/`-trim` handlers. Caps: 100,000 events or 50 MiB; on overflow only replayable events are dropped. API: `append(event)`, `peek(maxEvents)`, `ackThrough(n)`, `dropReplayable()`, `nonReplayable()`, `highestN()`, `oldestLogEvent()`. _As built:_ the files are written by a new overlay module, `overlay/src-electron/deviceOutbox.js`, which the handlers call. `dropReplayable(stream)` starts the new stream itself: the kept events are carried into it unnumbered and wait (`carried()`, `carry()`, `replayPending()`) until the replay, after which the sender numbers them and stores them in one record (`placeCarried()`), so a crash mid-replay loses none and places none twice. `initial` state events are not carried; the new stream gets its own. While a replay is pending (after a `restart` or an overflow, before the `hello` that starts it), the sender drops live replayable lines rather than storing them, and a replay that fails or is cut short by the app stopping has its stored lines discarded, unsent, by a new stream before the next replay. Neither loses a line only because the reader (P4-08) replays across log files from the server's cursor, not just the current file, and the server's time-and-hash cursor skips lines it has already seen. The main process fsyncs the folder after creating it, starting a segment or deleting segments (not on Windows, which cannot open a folder for it); a failed or short write closes the segment so the next append starts another; a damaged line before a file's last is logged, and the renderer logs the count at warn. `vrcx-outbox-append` takes only outbox records, at most 1,000 and 16 MiB an append.
- `client-desktop/device/sender.ts` (new): `hello` on start, on every reconnect, before retrying a failed request, on a new stream, after `restart`, and on a game-state change while told to wait. Numbering from `max(nextN, highestN + 1)`. Batches of up to 500 from `lastN + 1`, one request at a time, back-off on failure, keep-alive (empty batch) every 15 s only with an empty outbox, retry every 30 s on `wait`. On `restart`: keep the non-replayable events (`state` events and forwarded crash-relaunch lines), start a new random stream id, `hello`, then ask the reader (P4-08) to replay. An outbox for a stream the server answers `restart` to with nothing non-replayable is discarded.
- `client-desktop/device/identity.ts` (new): `deviceId` (UUID) and per-server stream id kept in `VRCXStorage`.
- `overlay/src-electron/serverConnection.js`: `ipcMain.handle('vrcx-device-hello' | 'vrcx-device-events' | 'vrcx-device-release-seat' | 'vrcx-device-forget', …)`, each a `fetchJson` call to the matching `/api/device/*` route of the current server with the bearer token, as `vrcx-rpc` (`:984`) does.
- `vrcx/src-electron/preload.js` patch: add `deviceHello`, `deviceEvents`, `releaseSeat`, `forgetDevice` to `vrcxDesktopAgent` (`:46`). Amend the patch that holds the sync entries after phase 2's 2.4 (today `patches/split-seams/desktop-client-connects-to-server.patch`, the one [10 §6.1](../10-delivery-plan.md) names). A patch is unavoidable: Electron loads the preload by path, so no alias or overlay file can add a `contextBridge` entry. Update its message to the intent: the desktop sends its game-log events to the server over its bearer session. _As built:_ the preload also gains `outboxRead`, `outboxAppend` and `outboxTrim` for the outbox files, and `getServerHealth` (`vrcx-server-health`, `/api/health` with the bearer token), which the seat line in the status bar already called; the main process fills the `hello`'s `name` and `platform`, which the renderer cannot read.
- `overlay/src/components/HeadlessServerStatus.vue`: the "Release seat" button from P4-02 now calls `releaseSeat`. _As built:_ the device routes answer `{ httpStatus, body, retryAfter }`, so the button reports a refusal as a failure.
- `scripts/coverage.mts`: 80% floor for `client-desktop/device/**`.

**Tests**

- `server/test/client-desktop/outbox.test.ts` (new, over the real segment files in a temporary folder): caps; overflow drops replayable events only; events survive a reopen. _As built:_ `server/test/client-desktop/outbox-files.test.ts` covers the files themselves (checksums, a torn last line, batched and immediate fsync, segment rotation and deletion, the data folder matching `main.js`'s `getVRCXPath()`).
- `server/test/client-desktop/sender.test.ts` (new), against 0.11c's fake server ([09 §2.2](../09-tests.md), "Device reader"): `hello` on each listed trigger; an `initial` hook after each successful `hello`; with 101 to 300 unsent and `nextN = 101`, the next new event is 301 and nothing is renumbered; `restart` carries `state` events and crash lines into the new stream; keep-alive only when empty. _As built:_ against an in-memory server in the test that follows the channel's rules (the harness's scripted device is a device, not a server); the sender is not started by anything until P4-08 wires it to the reader.
- `server/test/server-connection-device.test.ts` (new): the IPC handlers send the bearer token and never a cookie.

**Docs:** `client-desktop/README.md`: the outbox, where it is stored, per server. AGENTS.md §1 diagram label "agent channel (logs up, commands down)" becomes "device channel (events up, acknowledged)" in P4-12; here, add the device channel beside it.

**Release / rollout:** MINOR (0.14's class for `client-desktop/device/**`), release A. Nothing appends to the outbox until P4-08. Rollback: redeploy and downgrade the desktop by hand.

**Done when:** standard checks; `pnpm run build-electron` and the Electron smoke test of `.github/workflows/client-desktop.yaml` pass.

#### P4-08 Device reader (desktop)

Spec: 4.4 (reader half), [06 §3](../06-device-channel.md). Depends on: P4-07, P4-05 (so a release containing the reader always has the dry-run ingest).

**Changes**

- `client-desktop/device/reader.ts` (new): wraps the real `InteropApi.LogWatcher`.
  - `SetDateTill(date)`, first call: `hello`; start LogWatcher at `cursor − 1 s` (`Dotnet/LogWatcher.cs:215` skips lines at or before the time). If `hello` fails, start from the reader's own cursor (the newest stored `log` event's time, kept in `VRCXStorage`).
  - `Get()`: return lines to upstream and copy them to the outbox with `replay: true`, dropping lines at or before the last forwarded line. `GetLogLines()`: the same with `replay: false`, dropping lines already taken from `Get()` (`LogWatcher.cs:287-309`). Both parse the JSON string and keep `file` ([06 §1](../06-device-channel.md)). `GetNotificationLog(since)`: return and copy as `notification-log` events. Device-only types are filtered before the outbox, except `vrc-quit`.
  - Start-up reconcile: when `hello` succeeds after an offline start, a gap exists only if the server's cursor is older than `outbox.oldestLogEvent()` (or the reader's start point). Then `SetDateTill(cursor − 1 s)`, `Reset()`, wait two loop periods, drain `Get()` up to that event, and insert those lines ahead of the unsent events, renumbered after `lastN`.
  - Replay after overflow or `restart`: new stream (P4-07), `hello`, `SetDateTill(cursor − 1 s)`, `Reset()`, wait two seconds, drain `Get()` with `replay: true`; then the kept `state` events newer than the last replayed line, every kept crash line, then one `initial` event ([06 §3](../06-device-channel.md), _Starting a new stream_). Replayed lines newer than the last live line delivered are also passed to upstream (`LogWatcher.cs:292`).
  - Game state: each second, compare `AppApi.IsGameRunning()`/`IsSteamVRRunning()` with the last values; on a change append a `state` event with the device time. After every successful `hello`, append an `initial` event (after the replay when the `hello` starts one).
- `client-desktop/shims/install-globals.ts`: in headless mode, `window.LogWatcher = createDeviceReader(InteropApi.LogWatcher, …)`. No new patch: `installDesktopGlobals()` is already called from the Electron branch of `vrcx/src/plugins/interopApi.js:49-51`.
- `client-desktop/shims/update-loop.ts`: `localMachineLoop` drains the reader every tick; it passes lines to `addGameLogEvent` only while `watchState.isLoggedIn` (`:48`); game state comes from the reader. `client-desktop/device/backup-gate.ts` adds "or holds the seat" from the last `hello` reply.
- Conditional, only if 0.11c's .NET test showed the `Reset()`/`Get()` race and SP8 did not already add the lock: P4-08a, a new patch `patches/windows-native-dotnet/logwatcher-update-lock.patch` taking a lock around `Update()` in `Dotnet/LogWatcher.cs` ([10 §6.1](../10-delivery-plan.md)); its message records the race and why the wait is not enough. A separate PR so the .NET change is reviewed alone; `node scripts/dotnet-format.mts --check` and `dotnet test tests/dotnet/VRCX.Tests` in its "Done when".

**Tests**

- `server/test/client-desktop/reader.test.ts` (new), against 0.11c's fake `LogWatcher` ([09 §2.2](../09-tests.md), "Device reader"): first `SetDateTill` uses the server cursor minus one second; a renderer reload's `Get()` lines already forwarded are dropped; `GetLogLines()` drops lines taken from `Get()`; after `Reset()` the first `Get()` waits for the watcher pass; start-up reconcile replays only a real gap and discards no `state` event or crash line; after an overflow the replay goes before the kept state events, those inside the replay span are dropped, and one `initial` follows; lines reach upstream only while signed in; `state` events are captured before sign-in.
- 0.11c's .NET test: a replay from `cursor − 1 s` after `Reset()` emits exactly the lines after the cursor.
- S26 turns into an ordinary test.

**Docs**

- README "What this fork adds": "Game-log data that survives a restart" is added in P4-10, when rows are the server's; here, nothing user-visible changes.
- AGENTS.md §4 seam table, "Native globals" row: the desktop's `LogWatcher` is the device reader in headless mode.
- `client-desktop/README.md`: the reader, and that it runs before sign-in.

**Release / rollout:** MINOR, release A. Once merged, release A is cut ("Releases" below).

**Done when:** standard checks; by hand on a desktop: the outbox fills while the server is stopped and drains when it returns; `/api/health` shows `lastN` rising and the dry-run counters moving.

#### Release A and the dry run

1. Merge the open `release/next` PR once P4-01 to P4-08 are on `main` ([docs/release.md](../../../release.md)). The release notes say: a desktop must be downgraded by hand after a server rollback; Discord and the settings backup need the desktop running.
2. Before deploying, the start-up safety copy is taken as usual (`VRCX_DB_BACKUPS`).
3. The owner plays at least ten complete sessions that between them include a server restart mid-session, a world hop, videos, a game exit, and a session with `VRCX_gameLogDisabled` on ([09 §5](../09-tests.md)). After each, record the `/api/health` dry-run counters and every `ingest dry-run difference` line with its explanation.
4. An unexplained difference is fixed in a follow-up PR on `main` (a PATCH or MINOR as the planner derives) and the checklist continues; a difference that ingest cannot fix triggers D12's fallback (§4).
5. The record (counters, differences, explanations, the R12 lookup counts) goes into P4-13's acceptance file.

### Release B

#### P4-09 Session drives the server's game state

Spec: 4.2 and 4.6 ([06 §5.1, §5.1.1, §5.3](../06-device-channel.md)). Depends on: the dry-run checklist passed. Ingest stays dry-run in this PR.

**Changes**

- `server/src/device/session.ts`: on open, clear `lastLocation` without writing, then `runLastLocationResetFlow(at)` and `runUpdateIsGameRunningFlow(true, steamVR)` (`vrcx/src/coordinators/gameCoordinator.js:75`), then the event-time fix-ups of [06 §5.1](../06-device-channel.md): set `$online_for` and `$previousAvatarSwapTime` to `at` after the flow (`vrcx/src/stores/user.js:908-912`); on stop, read `$online_for` first, then after the flow `gameStore.setLastSession(at − start, at)` (`vrcx/src/stores/game.js:73`) and rewrite `VRCX_lastGameSessionMs`/`…OfflineAt`, and `$offline_for = at` (`user.js:914-918`). An `initial` stop is stamped with the session's last line time. SteamVR changes call the flow with the new value.
- `server/src/device/seed.ts`: applies its decision (P4-06) at open: rule 1 copies the context's location and player list; rule 2 runs the rebuild.
- `server/src/device/rebuild.ts` (new): the fork query of [06 §5.3](../06-device-channel.md): the newest `gamelog_location` not in `device_api_location`, then its `gamelog_join_leave` rows with `created_at` at or after it, ordered by id, no limit and no date window; then what `tryLoadPlayerList` (`gameLogCoordinator.js:45`) does with them, with lookups under P4-05's budget. Usable in replay mode, into a replay context.
- The server's `database` facade: `getGamelogDatabase` returns no rows when `currentCaller() === SERVER_CALLER`, so upstream's own `tryLoadPlayerList` (`vrcx/src/stores/gameLog/index.js:164-171`) ends at `gameLogCoordinator.js:60`; RPC callers get upstream's answer. Put it beside `feed-dedup.ts`'s facade wrapping (or the phase-3 gate that replaced it).
- Boot: in `serve` (`server/src/cli.ts`, between `bootstrapSession` at `:762` and `restoreSession` at `:776`), a session stored open under the same MINOR sets upstream's game-running flag (`gameStore` setter, without the flow) and marks the session Detached; another MINOR's flag is ignored. After the friends list loads, the rebuild runs; device requests stay 503 until it has finished.
- Close rules (P4-06) now close through the flows, stamped as 06 §5.4 says; a close at the server's time records its "left" row ids in `device_api_location` as `serverClose`.
- Ingest: a line in an open session uses `locationStore.lastLocation.location` and the shared state, not the replay context ([06 §4](../06-device-channel.md)). Still dry-run: rows computed and compared, not stored. The dry-run comparator now also covers the in-session path (§4, risk 1).

**Tests**

- `server/test/device/session-live.test.ts` (new): open and stop flows called with `at`; `$online_for`, `$offline_for` and the last-session keys carry `at`; the second reset inside `runUpdateIsGameRunningFlow` writes nothing.
- `server/test/device/rebuild.test.ts` (new): more than 500 rows since the location are all read; server-stamped rows are skipped; replay mode fills a context, not `lastLocation`.
- `server/test/device/boot.test.ts` (new): the stored flag sets the game-running flag before sign-in; a `user-location` frame during start-up writes no world-join row; another MINOR's flag is ignored.
- S9, S10 and S32 turn into ordinary tests.

**Docs:** AGENTS.md §1 ownership table: "Game state (`isGameRunning`, the current instance) | server, from the device channel". README "What this fork adds": "Auto Change Status works with the headless server" (it passes its gate from here, [06 §5.1](../06-device-channel.md)).

**Release / rollout:** MINOR, release B. From here the server stops writing API world joins while a session is open (G4). Rollback: redeploy the release A image; its boot ignores this MINOR's session flag.

**Done when:** standard checks; by hand: Auto Change Status changes status when the instance empties and fills ([09 §7](../09-tests.md)).

#### P4-10 The switch: the server commits game-log rows

Spec: 4.6 (main part), [06 §6](../06-device-channel.md), [appendix A](../appendix-a-database-methods.md). Depends on: P4-09.

**Changes**

- The manifest (phase-3 3.1, in `shared/protocol`): the writers a log line can reach become `event` (appendix A, "writers a log line can reach", `addAvatarTimeSpent`, `recordNotificationDelivery`, `addNotificationToDatabase` for every type, `groupChange` already `event`). `addGamelogEventToDatabase` gets the class "forward as a line" ([06 §6](../06-device-channel.md)). The `db` target refuses `event` methods from clients (3.1's enforcement); the manifest contract test is updated.
- `client-desktop/shims/database.ts` (or the gate shim phase 3 put in its place): `event` methods return the empty value (3.2); `addGamelogEventToDatabase(entry)` appends a synthetic `event` line `[file='', dt=entry.created_at, 'event', entry.data]` to the outbox as a non-replayable event and returns the empty value.
- `server/src/ingest/device-ingest.ts`: remove the dry-run mode, the comparator and its health counters (`server/src/ingest/dry-run.ts` deleted); writes go through the gate as ingest rows and are pushed to clients as `row` messages (3.2). `notification-log` events and `notification` lines go to `notificationStore.handleGameLogNotification` (`vrcx/src/stores/notification/gameLogNotifications.js:44`).
- The server skips `runRestartCrashedGameFlow` already (`VrcClosedGracefully → true`, P4-03); add a test that it never writes or relaunches.

**Tests**

- `server/test/ingest/idempotent.property.test.ts` (new, fast-check, [09 §4](../09-tests.md)): any prefix of a recorded stream sent twice, with a server restart at any point, commits the same rows as once.
- `server/test/client-desktop/crash-line.test.ts` (new): the shim turns the crash-relaunch write into one outbox line and calls no RPC.
- `server/test/manifest.test.ts` (phase 3's): the new classes.
- S7, S8, S17, S18, S23, S24, S30 and S31 turn into ordinary tests.

**Docs**

- README "What this fork adds": "Game-log data survives a server or client restart: the desktop keeps what the server has not stored and re-reads VRChat's log after any gap" and "Live Game Log in the browser" if phase 3 did not add it.
- `docs/known-limitations.md`: the limits of [06 §11](../06-device-channel.md), one line each.
- AGENTS.md §4 seam table: the ingest row loses "dry run".
- `patches/` messages: none change in this PR.

**Release / rollout:** MINOR, release B. Rollback to release A ([10 §5](../10-delivery-plan.md)): redeploy the A image and downgrade desktops by hand; lines played meanwhile stay in VRChat's log and are replayed at the cursor. S28 (P4-13) checks this once.

**Done when:** standard checks; `pnpm run server -- query "SELECT count(*) FROM device_dead_letter"` on the owner's server after a session is 0 or explained.

#### P4-11 API world-join clean-up

Spec: 4.6 (the §5.8 part), [06 §5.8](../06-device-channel.md). Depends on: P4-10. Can run in parallel with P4-12.

**Changes**

- `server/src/ingest/api-row-cleanup.ts` (new): when ingest writes a log-stamped `gamelog_location` row, open a span for that location from its `created_at`; close it at the next location row of the same device's lines, `vrc-quit`, a change of file, or a stop state event. At close, delete every `apiLocation` row for the same location whose `created_at` lies in the span widened by the tolerance (`VRCX_API_ROW_TOLERANCE_SECONDS`, default 60), remove its id from `device_api_location`, and publish `changed` for the set `gamelog` ([04 §2](../04-sync-channel.md)). The deletion is one statement through the gateway, in the ingest scope.
- `server/src/device/store.ts`: `pruneDeviceTables` keeps an `apiLocation` id while any known device's cursor is older than its row, and for at least 24 hours (P4-01 already implements the rule; this PR adds forgetting a device to it).

**Tests:** `server/test/ingest/api-row-cleanup.test.ts` (new): an API row inside the widened span is deleted and `changed gamelog` published; a Quest visit to the same instance after the PC span is kept; an API row stamped before the log row because the device clock is ahead is removed; an unmatched API row is kept ([09 §2.2](../09-tests.md), "API-row clean-up").

**Docs:** `server/README.md`: `VRCX_API_ROW_TOLERANCE_SECONDS`. `docs/known-limitations.md`: "an API world-join row outside the tolerance stays as a second row".

**Release / rollout:** MINOR, release B. Deletes upstream rows; the start-up safety copy covers a mistake. Rollback: redeploy.

**Done when:** standard checks; on a copy of the owner's database, a dry query (the span match as a `SELECT`) run before merging lists the rows it would delete; record the count in the PR.

#### P4-12 Agent channel removed; Current Instance and the clock on the server

Spec: 4.7, [06 §8, §9, §12](../06-device-channel.md). Depends on: P4-10.

**Changes**

- Delete `server/src/agent.ts` and `server/test/agent.test.ts`. `server/src/http-server.ts`: remove `isAgent` and `desktopAgent.attach` from `handleUpgrade` (`:678-712`) and the import at `:23`. `server/src/globals.ts`: remove the `desktopAgent` import (`:14`); `createAgentAwarePolyfill` becomes `createNativeAnswerPolyfill`.
- `overlay/src-electron/serverConnection.js`: delete `connectAgentSocket` (`:251`), `agentSocket`, `agentReconnectTimer` and their calls at `:652`, `:667`; update its header comment (`:4`).
- `server/src/shims/clock.ts`: `now()` returns `Date.now()` while the seat holder is attached, otherwise the seat holder's (or the newest device's) last contact, from `server/src/device/registry.ts`. Its header comment is rewritten.
- Current Instance ([06 §9](../06-device-channel.md)): `overlay/src/stores/currentInstance.js` gains `setPublisher(enabled)` and `setClock(fn)`; `syncLeavers` (`:131`), `buildLive` (`:156`) and the game-closed watcher (`:203`) read the injected clock instead of `Date.now()`. A fork file, so no patch. The server instantiates the store after `bootstrapSession` with `setPublisher(true)` and a clock ingest sets to the line's `dt` (or the state event's `at`). `client-desktop/shims/update-loop.ts`: `installCurrentInstanceSync()` (`:68`) stays (it applies remote snapshots); the desktop store is created with `setPublisher(false)`.
- `docs/external-api.md:25`: drop `/api/agent` from the list of routes the API does not expose; `:125` "a desktop agent" becomes "a desktop client".

**Tests**

- `server/test/clock.test.ts`: the horizon follows the registry, not an agent.
- `overlay/src/stores/__tests__/currentInstance.test.js`: leave and update times come from the injected clock; a store with `setPublisher(false)` never writes `VRCX_currentInstanceSnapshot`.
- `server/test/http-server.test.ts`: an upgrade to `/api/agent` is destroyed like any unknown path.
- `server/test/native-answers.test.ts` keeps passing with no agent in the module graph.

**Docs**

- AGENTS.md §1 diagram: the "agent channel (logs up, commands down)" arrow becomes "device channel (events up, acknowledged)"; the ownership table's "Provided to the server over the agent channel" becomes "game-log lines and game state over the device channel; outputs stay on the device"; §1 OS table row "Server connection, RPC, agent channel" drops "agent channel"; §3.7 `AppApi` row: answer table only; §4 "Native capabilities → server" row is replaced by "Device events → server: `client-desktop/device/` ↔ `/api/device/*` ↔ `server/src/ingest/`"; the alias-map row for `clock.js` says "bounded by the device registry"; §7 `serve` comment "for clients + agent" becomes "for clients and devices".
- `docs/known-limitations.md`: "One desktop agent at a time" becomes the seat rule; the `speechSynthesis` line drops "agent channel".
- README "What this fork adds": the Current Instance bullet says it is kept by the server, so it is right with the desktop closed.

**Release / rollout:** MINOR, release B. Once merged, release B is cut. Rollback: redeploy A; a B desktop must be downgraded by hand.

**Done when:** standard checks; a search of fork paths for `desktopAgent`, `/api/agent` and `connectAgentSocket` finds nothing outside `docs/specs/`.

#### P4-13 Release B acceptance and S28

Spec: phase 4 acceptance, S28, [09 §7](../09-tests.md). Depends on: P4-12 tagged as a release candidate. Docs only; no release.

**Changes**

- `docs/specs/single-owner-sync/plans/records/phase-4.md` (new): release A's dry-run record (sessions, checklist coverage, differences and explanations, lookup counts for R12); release B's manual checks (Auto Change Status, Discord location, one overlay alert on "Always", no backup on a PC without VRChat); the 40-player instance check (at most one upstream request per unknown player, from the fake's or the server's request log); S28's run.
- S28, by hand against the tagged 4A and 4B images and desktop builds: with a session open and a stale outbox, server B → A and desktop downgraded by hand, then both forward to B. Expect: no row twice or missing (compare game-log table counts and a `GROUP BY` on the unique keys with a copy taken before), the session flag from the other MINOR ignored at boot, the A reader discards B's unknown stream and replays, the B reader carries its `state` events and crash lines into a new stream on `restart`.

**Done when:** the record is reviewed by the owner; `pnpm run format:check`.

## 2. Order and parallelism

```
P4-01 ─┬─ P4-02 ─┬────────────── P4-05 ── P4-06 ─┐
       │         └─ P4-07 ──────────────── P4-08 ─┴─ release A ── dry run
P4-03 ── P4-04 ──────────────── (before P4-05)
                                     dry run ── P4-09 ── P4-10 ─┬─ P4-11
                                                                 └─ P4-12 ── release B ── P4-13
```

- P4-01 and P4-03 can start together.
- P4-07 can be built beside P4-05 and P4-06 once P4-02 is in; P4-08 merges after P4-05, so a release containing the reader always has ingest.
- P4-04 must merge before P4-05.
- P4-08a (LogWatcher lock) is independent and only if needed; it merges before release A.
- P4-11 and P4-12 can run in parallel after P4-10.

## 3. Phase acceptance

| Acceptance item ([10 §2](../10-delivery-plan.md), [09 §2](../09-tests.md))                                     | Delivered by                           |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Release A: S25                                                                                                 | P4-04                                  |
| Release A: S26                                                                                                 | P4-07, P4-08                           |
| Release A: S33                                                                                                 | P4-05                                  |
| Release A: dry run with no unexplained difference over the checklist                                           | P4-05, P4-06, P4-08; record in P4-13   |
| Release A: nothing in the "what is live" table acts (native calls inert, no game-log rows, no `isGameRunning`) | P4-04, P4-05, P4-06                    |
| Device endpoints refuse a cookie session ([13 §4.8](../13-access-control.md))                                  | P4-02                                  |
| Native-answers contract test                                                                                   | P4-03                                  |
| Game-log types and ingest-location contract tests                                                              | P4-05                                  |
| Release B: S9, S10, S32                                                                                        | P4-09                                  |
| Release B: S7, S8, S17, S18, S23, S24, S30, S31                                                                | P4-10                                  |
| Release B: idempotent-ingest property                                                                          | P4-10                                  |
| Release B: at most one upstream request per unknown player in a 40-player instance                             | P4-05 (budget), measured in P4-13      |
| Release B: manual checks of [09 §7](../09-tests.md)                                                            | P4-04, P4-09, P4-12; recorded in P4-13 |
| S28 release-candidate check                                                                                    | P4-13                                  |
| API world joins replaced by log rows ([06 §5.8](../06-device-channel.md))                                      | P4-11                                  |
| Agent channel removed; Current Instance and clock on the server                                                | P4-12                                  |

## 4. Risks and open questions

**Risks**

1. **The dry run does not exercise the in-session path.** In release A the server's `isGameRunning` stays false, so every line runs as an idle replay (`gameLogCoordinator.js:163`, `:187`, `:322`, `:355`, `:393` gate on it). The session seeding, the rebuild and the live branches are first run for real in release B. Mitigation: P4-09 turns sessions on while ingest is still dry-run, and the owner plays at least three sessions on a build with P4-09 before P4-10 merges, with the comparator running. This adds calendar time to release B; the owner decides (open decision P4-Q1).
2. **SP4 or the dry run fails in a way ingest cannot fix.** D12's fallback (decided 9 December 2026) applies: the desktop replays from its log after a failed write, the reader keeps P4-07/P4-08's outbox, and P4-09 to P4-11 are not built. P4-01 to P4-04 still stand on their own.
3. **The comparator's settle window.** A desktop write that fails while the server is down shows as `serverOnly`. Such lines are today's G1 loss, not a server error; the record must classify them by hand.
4. **IndexedDB strict durability in Electron** (R8). Settled: the owner chose the file outbox on 10 December 2026 ([decision 0012](../../../decisions/0012-desktop-outbox-storage.md)), so SP6's hand checks are not needed.
5. **Upstream sync during the phase.** A change to `addGameLogEntry`, `processGameLogEvent` or `updateGameLog` fails P4-05's drift test; re-read the copied rule and re-run SP4.

**Open questions (owner decides before the PR starts)**

The first five are open decisions P4-Q1 to P4-Q5 in [10 §8](../10-delivery-plan.md), with these recommendations.

1. **P4-Q1**, before P4-10: is the extra in-session dry run of risk 1 wanted, and for how many sessions? Recommended: yes, at least three sessions.
2. **P4-Q2**, before P4-02: who may forget a device? This plan applies the release-seat rule (bearer desktop session only), as [06 §5.5](../06-device-channel.md) now states it. A browser-side "forget" would need 0.4's origin rule instead.
3. **P4-Q3**, before P4-05: the lookup budget (proposed 30 a minute, `VRCX_INGEST_LOOKUPS_PER_MINUTE`) and the known-missing cache's lifetime (proposed 24 hours, `VRCX_INGEST_MISSING_USER_HOURS`), [06 §13](../06-device-channel.md).
4. **P4-Q4**, before P4-05: are dry-run differences only logged and counted (this plan, and [06 §4.1](../06-device-channel.md)'s recommendation), or also stored in a fork table so they survive the mid-session restart on the checklist? Storing them adds a table that P4-10 must drop.
5. **P4-Q5**, before P4-06: N for close rules 4 and 5 (proposed 10 minutes, `VRCX_SESSION_CLOSE_MINUTES`) and the §5.8 tolerance (proposed 60 s, `VRCX_API_ROW_TOLERANCE_SECONDS`), [06 §13](../06-device-channel.md).
6. Before P4-04: the start-up backup path ([06 §7](../06-device-channel.md), open question). Accept that `checkAutoBackupRestoreVrcRegistry` takes a due backup at start without the device condition, or move the condition into a fork helper the patch calls from both paths? Recommended, by 06 §7: accept it and say so in the patch's message (P4-04). It has no id in 10 §8 yet (§5).
7. Decisions D2, D3, D4, D8 and D13 do not block this phase. D12 was decided on 9 December 2026 (the chosen plan is kept); its smaller plan stays the fallback of risk 2.

## 5. Spec discrepancies

Checked against the corrected spec on 9 December 2026.

**Fixed in the spec, 9 December 2026:**

1. **Where `/api/session/refresh` becomes header-only.** [13 §4.7](../13-access-control.md) puts it in task 0.4, and §4.8 relies on it; [06 §2](../06-device-channel.md) and [10 §2](../10-delivery-plan.md) item 0.4 agree. P4-02 checks it again.
2. **Route names.** [06 §2](../06-device-channel.md) and [appendix B §2](../appendix-b-schemas.md) name `POST /api/device/release-seat` and `POST /api/device/forget`, with `ForgetDevice` schemas; [06 §5.5](../06-device-channel.md) says forgetting follows the release-seat rule (open decision P4-Q2).
3. **What the dry run does with sessions.** [06 §4.1](../06-device-channel.md), [10 §2](../10-delivery-plan.md) item 4.2 and the release A table, and [09 §5](../09-tests.md) say sessions are tracked in the registry only, every line is an idle replay, a live stop event closes the replay context's play at its `at`, and the in-session path first runs in release B (open decision P4-Q1).
4. **How the dry run captures and compares.** [06 §4.1](../06-device-channel.md) and [09 §5](../09-tests.md) name the capture point, the unique key, the settle window, the health counters and what survives a restart (open decision P4-Q4).
5. **Config writes in the dry run.** The release A tables of [10 §2](../10-delivery-plan.md) and [09 §5](../09-tests.md) have the row "config writes from device lines: refused".
6. **The start-up backup path.** [06 §7](../06-device-channel.md) describes it and leaves accept-or-move as an open question, recommending accept (§4, open question 6).
7. **`/api/health` before 2.8.** [10 §2](../10-delivery-plan.md) item 4.1 says the registry adds the device section to 2.8's health.
8. **Batch size.** [appendix B §2](../appendix-b-schemas.md) says the 1,000 cap is the server's and the reader sends at most 500.
9. **Unspecified numbers.** [06 §13](../06-device-channel.md) gives the proposed values and environment variable names (open decisions P4-Q3 and P4-Q5).

**Still open:**

1. **The start-up backup question has no decision id.** [06 §7](../06-device-channel.md) records it as an open question, but [10 §8](../10-delivery-plan.md) does not list it, though it blocks the wording of P4-04's patch message. Fix: add it to 10 §8 (for example as P4-Q6) with 06 §7's recommendation.
2. **09 §5 cites the plan's numbering.** It calls the in-session dry run "phase-4 plan, risk 1" and the stored differences "open question 4"; the ids are now P4-Q1 and P4-Q4 ([10 §8](../10-delivery-plan.md)). Wording only.
