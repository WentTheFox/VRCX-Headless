# Phase 2 plan: sync channel and reliable RPC

Part of the [single-owner sync spec](../README.md). This plan turns phase 2 of [10](../10-delivery-plan.md) §2 into pull requests. It says how; the spec says what and why.

**Scope.** One typed server-to-client channel, `/api/sync`, with sequence numbers, resume and resync, used by both clients through one link module in `shared/link`. `/api/stream`, the `vrcx-headless-*` frames and the stream shims go. RPC gains request ids, retries, a request record and `request.status`, so a user's write is applied once or reported unknown. `/api/health`, the soak workflow and, if D8 says so, Playwright.

**Spec tasks covered:** 2.0 (spike SP3), 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10 ([10](../10-delivery-plan.md) §2).

**Prerequisites.**

- Phase 0 merged, in particular: the 0.1a to 0.1c access-control PRs in phase-0a (0.1a's `patches/security/parameterise-user-queries.patch`, table-prefix rule and RPC type checks; `server/src/rpc-access.ts`, its method lists, the one config read function, `/auth` answered locally by the server); the 0.4 request-hardening PR in phase-0a (Origin rule, `revoked_session`); the 0.11a to 0.11c harness PRs in phase-0b (fake VRChat, launcher, scripted client, headless client and its alias set, scenarios S1 to S44 as `test.fails`); the 0.12 contract-test PR in phase-0b (the parser-based scan helpers); the 0.14 release-planner PR in phase-0b (`shared/**` is MINOR, PROTOCOL bump rule); the 0.10 tooling PR in phase-0b (knip, dependency-cruiser).
- Phase 1 merged: the gateway and `scopeDatabaseCalls` under `server/src/db/` (1.1), every RPC target scoped (07 §3.1), settled statements and the provisional `user` allow-list (1.4). P2-10 needs the hook 1.4 leaves for adding rows to a wrapped write's transaction ([07](../07-database-worker.md) §3.3).
- Spike SP7 passed or its fallback chosen, before P2-10 ([09](../09-tests.md) §6).
- Decision D8 taken before the phase starts ([10](../10-delivery-plan.md) §8, "blocks phase 2").

**Release kind.** MINOR. Every PR that changes `server/src/**`, `shared/**` or an upstream file the server loads is a MINOR under `server/scripts/release-plan.ts` and 0.14's rule for `shared/**` ([10](../10-delivery-plan.md) §1). Each PR leaves `main` releasable, but the owner should hold the `release/next` PR until P2-12 has merged, so phase 2 ships as one MINOR and one PROTOCOL bump. P2-00, P2-13 and P2-14 produce no release.

## 1. Pull requests

Paths are relative to the repository root. `src/**` and `src-electron/**` are inside `vrcx/` as built by `pnpm run vrcx:apply`. "Done when" always includes the common checklist:

```bash
pnpm run typecheck && pnpm run lint && pnpm run format:check
pnpm run test:server && pnpm test
node scripts/check-upstream-format.mts
pnpm run vrcx:check
node scripts/coverage.mts --base=main
```

plus the `integration` workflow green for the pull-request set ([09](../09-tests.md) §2.3), and the PR-specific checks listed.

---

### P2-00 Spike SP3: resync on a long-running session

- **Spec tasks:** 2.0 ([09](../09-tests.md) §6 SP3, [04](../04-sync-channel.md) §7).
- **Depends on:** nothing in this phase. Runs in parallel with P2-01 to P2-03. Blocks P2-04 and everything after it ("before any link work").

**Changes.**

- A throwaway prototype, not merged: a dev-console script for the desktop renderer (headless mode) and for a browser tab, run against today's `/api/stream`. It performs [04](../04-sync-channel.md) §7.1 steps 3 to 6 by hand:
  - desktop form: `userStore` current-user reload, `friendStore.refreshFriends()` with `watchState.isFriendsLoaded` left `true`, then `syncFriendSearchIndex` per friend, `tryApplyFriendOrder`, `getAllUserStats`, `seedFriendOnlineSince`, and the "desktop form: call" loaders of §7.4;
  - full form: `AppDebug.dontLogMeOut = true`, `runInitFriendsListFlow` (`src/coordinators/friendSyncCoordinator.js:98`), restore the flag, then the §7.4 "call" loaders;
  - alerts muted by monkeypatching the two alert functions' sinks for the duration (the real hook is P2-07).
- A snapshot helper in the same script records, before and after: `locationStore.lastLocation.playerList` (each entry's `lastAvatar` and join time), `photonStore.photonLobby` (`src/stores/photon.js`), `watchState.isLoggedIn`, `watchState.isFriendsLoaded`.
- New, merged: `docs/specs/single-owner-sync/spikes/sp3-resync.md` (or wherever phase-0b's SP4/SP6/SP8 records live; use the same folder). It records: build, session length (at least three hours), desktop mid-game with at least eight players in the instance, a world hop during the session, the before/after snapshots, whether any toast or logout happened, and a verdict. On failure it records the fallback ("reload the page on resync") as chosen, and P2-09 changes accordingly.

**Tests.** None merged. The record is the result.

**Docs.** The record only.

**Release / rollout.** No release.

**Done when.**

- [ ] The record shows the player list, `photonLobby` and every player's `lastAvatar` unchanged after the desktop form, and no client logged out by either form.
- [ ] `pnpm run format:check` passes on the record.

---

### P2-01 `shared/protocol`: schemas, codec, access lists, protocol version

- **Spec tasks:** 2.1 ([08](../08-structure-and-tooling.md) §1, §2, §4, §7.3; [appendix B](../appendix-b-schemas.md) §1, §3).
- **Depends on:** phase 0 (`server/src/rpc-access.ts` from 0.1a–0.1c; 0.14's release rule), phase 1.

**Changes.**

- `shared/protocol/codec.ts` (new): `server/src/rpc-codec.ts` moved with `git mv` in its own commit, unchanged (`rpcReplacer`, `encodeRpcValue`, `decodeRpcValue`). A second commit updates its header comment and every importer:
  - `server/src/rpc.ts`, `server/src/http-server.ts`, `server/src/config-sync.ts`;
  - `client-web/shims/rpc-client.ts:12` and `client-desktop/shims/agent-rpc.ts:28`, which then no longer import from `server/` ([08](../08-structure-and-tooling.md) §2);
  - `server/test/config-sync.test.ts`, `server/test/rpc-seam-contract.test.ts`.
- `shared/protocol/version.ts` (new): `PROTOCOL = 1`, `CLOSE_CODES` (`slowConsumer: 4001`, `protocol: 4002`, `shuttingDown: 4003`, `replaced: 4004`, `sessionEnded: 4005`), `parseMajorMinor(version)` (first two dot parts of `buildServerVersion()`'s output, `server/src/globals.ts:88`), `compareMajorMinor(a, b)`.
- `shared/protocol/messages.ts` (new): appendix B §1 as written, with `zod/v4`: `ConnectQuery`, `Hello`, `VrcFrame`, `Observed`, `Row`, `Changed`, `Notification`, `Notice`, `Config`, `Resync`, `Heartbeat`, `ServerMessage`, `ProtocolCloseReason`, `ConfigSnapshot`. Appendix B now has both phase-2 details: `Config.version` accepts `0`, meaning unversioned, until 3.5 ([04](../04-sync-channel.md) §2), and `Observed.kind` keeps `groupInstances`. Inferred types are exported with `z.infer` for `import type` use.
- `shared/protocol/access.ts` (new): the per-target method-name lists (`DB_CLIENT_METHODS`, `CONFIG_METHODS`, `WEBAPI_METHODS`, `UPDATE_METHODS`, `USERCACHE_METHODS`, `ENTITYCACHE_METHODS`, `APIKEYS_METHODS`) moved out of `server/src/rpc-access.ts`, plus `REQUEST_METHODS = ['status']` (served from P2-10). Plain `as const` arrays, no imports. `server/src/rpc-access.ts` imports them and keeps everything else ([13](../13-access-control.md) §4.4.1).
- `shared/protocol/rpc.ts` (new): `RequestId`, `RpcRequest` (built from `access.ts`), `RpcReply` with its `code` enum, `RequestStatusArgs`, `RequestStatusReply` (appendix B §3, §3.1). `SettingsChange` and `ConfigReadResult` wait for 3.5.
- `shared/protocol/package.json` is not added. Node is told the format by the resolve hook instead (next item).
- `server/hooks.mts:83-91`: force `module-typescript` for `.ts` targets under `shared/` as well as `vrcx/src/` ([08](../08-structure-and-tooling.md) §1). Rename `srcRoot` use into a small `forcedEsmRoots` list.
- `server/package.json`: add `"zod": "^3.25.76"` (the range of `vrcx/package.json:126`) if 0.9 or 0.11 has not already. `node server/scripts/check-deps.ts` must pass. `pnpm install`, commit `pnpm-lock.yaml`.
- `tsconfig.json`: `include` gains `shared/**/*.ts`.
- `tsconfig.protocol.json` (new): `extends ./tsconfig.json`, `include: ["shared/protocol/**/*.ts"]`, strict flags written inline (`strict`, `noImplicitAny`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, `noFallthroughCasesInSwitch`, `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`, `useUnknownInCatchVariables`, `checkJs: false`), with `@tsconfig/strictest` as the reference list, not installed ([08](../08-structure-and-tooling.md) §4; decision P2-Q3, §4).
- `package.json`: script `"typecheck:protocol": "tsc -p tsconfig.protocol.json"`, and `typecheck` runs both (`tsc -p . && tsc -p tsconfig.protocol.json`), so `ci.yaml:59` and the hook pick it up unchanged.
- `scripts/git-hooks.mts`: add `shared` to the type-check trigger (`:71`), the server-tests trigger (`:99`) and the app-tests trigger (`:105`) ([08](../08-structure-and-tooling.md) §7.3).
- `scripts/coverage.mts:40-47`: server suite `include` gains `shared/**/*.ts`; a per-glob threshold `'shared/protocol/**': { lines: 90, branches: 90 }` ([08](../08-structure-and-tooling.md) §5). If 0.5 has not yet switched the list to `*.ts`, it has by now; check.
- `server/vitest.config.ts`: add a `protocol` project (`include: ['server/test/protocol/**/*.test.ts']`) beside the existing include, as 08 §5 asks. Keep the shared `define`, plugin and alias.
- `.github/workflows/client-desktop.yaml:19-39`: `shared/**` in both `push` and `pull_request` `paths`.
- `.github/workflows/server-docker.yaml:10-28`: `shared/**` in `push.paths`.
- `server/Dockerfile`: `COPY shared ./shared` in the web-client stage (beside `:99-101`) and the runtime stage (beside `:140-141`).
- oxlint fork-paths block (0.7), dependency-cruiser and knip configs (0.10): add `shared/`. dependency-cruiser gets the two rules for the new folder: `shared/protocol` may import only `zod/v4`; `shared/**` may not import `vrcx/src/**` or `server/**`. Clients may import `shared/**`.
- `server/scripts/release-plan.ts`: confirm 0.14 already classes `shared/**` as MINOR; if not, add the rule and its pin in `server/test/release-plan.test.ts`.

**Tests.**

- `server/test/protocol/messages.test.ts` (new): each schema parses a valid sample and rejects a malformed one; `ServerMessage` parses every `t`; `Hello` with an unknown `protocol` number still parses (04 §5); `ProtocolCloseReason` serialised is at most 123 bytes for the longest `serverVersion`; `ConnectQuery` coerces string numbers and rejects a bad client id.
- `server/test/protocol/codec.test.ts` (new): the codec cases moved from `server/test/rpc-seam-contract.test.ts:84-105`, plus the fast-check **codec property** ([09](../09-tests.md) §4): any JSON value with `Map`, `Set` and `undefined`-in-array nodes survives `decode(JSON.parse(JSON.stringify(x, rpcReplacer)))` and `decode(encode(x))`. 3.1 widens the generator to the manifest.
- `server/test/protocol/access.test.ts` (new): `server/src/rpc-access.ts` enforces exactly the lists in `shared/protocol/access.ts` (identity of the arrays, no copy); `RpcRequest` refuses a method not on its target's list.
- `server/test/protocol/version.test.ts` (new): `parseMajorMinor('20261114.10.0') === '20261114.10'`, comparisons.
- The boot test (0.12) and `node server/scripts/check-deps.ts` pass with `shared/` loaded through the hook.

No scenario changes state.

**Docs.**

- AGENTS.md §1 "Repository layout": a `shared/` row ("ours; wire contract and client link; imports nothing from `vrcx/` or `server/`"). §1 "Language": `shared/` is TypeScript, and `shared/protocol` has a strict project.
- AGENTS.md §6.2: add "`zod` bumped upstream? `server/package.json` follows; `shared/protocol` imports only `zod/v4`" ([08](../08-structure-and-tooling.md) §7.1).
- Header comment of `shared/protocol/codec.ts`.

**Release / rollout.** MINOR. No wire change: the codec is byte-identical. Rollback: redeploy the previous image.

**Done when.**

- [ ] Common checklist.
- [ ] `pnpm run typecheck:protocol` passes; a deliberate `any` in `shared/protocol` fails it.
- [ ] `grep -rn "server/src/rpc-codec" client-web client-desktop` finds nothing.
- [ ] `docker build -f server/Dockerfile .` succeeds and the container reaches "Serving on" (AGENTS.md §6.2 boot check).
- [ ] `pnpm run build-web` succeeds (Vite resolves `../../shared/...` from `client-web/`).

---

### P2-02 Sync hub and `/api/sync`

- **Spec tasks:** 2.2 ([04](../04-sync-channel.md) §1–§5, §8).
- **Depends on:** P2-01; 0.4 (revocation table and Origin check).

**Changes.**

- `server/src/sync/hub.ts` (new): `createSyncHub({ now, randomEpoch, limits })` returns `{ publish(message), connect(ws, query, session), closeAll(code), stats(), onResyncNeeded() }`.
  - `epoch`: random at creation (`crypto.randomUUID()` without dashes, at most 64 characters).
  - `publish(message)`: assigns `seq = last + 1` to replicated types (`vrc`, `observed`, `row`, `changed`, `notification`, `notice`, `config`), serialises once (`JSON.stringify`), appends `{ seq, text, bytes, at }` to the replay buffer, sends the same text to every open session. `resync` and `hb` carry no `seq` and are not buffered.
  - `resumePlan(epoch, after)`: `'resume'` only when the epoch matches, the buffer still holds `after + 1`, and the bytes after `after` are at most 4 MiB; otherwise `'resync'` ([04](../04-sync-channel.md) §4, §4.2). Whole or refused.
- `server/src/sync/replay-buffer.ts` (new): ring of entries trimmed by age (60 s), count (5,000) and bytes (16 MiB), whichever bites first. `slice(after)` returns the entries after a `seq`, or `null` if rolled past. Limits are constructor options so the soak can tune them.
- `server/src/sync/client-session.ts` (new): one per connection.
  - Sends `hello` first: `protocol`, `serverVersion` (`parseMajorMinor(buildServerVersion(...))`), `epoch`, `seq` (last published), `resumed`, `server` (today's server name).
  - Replay with flow control: writes the next chunk only when `ws.bufferedAmount` is below 1 MiB (poll on `drain` of the underlying socket, or a 10 ms timer). Live messages published during the replay queue behind it.
  - Slow consumer: closes with 4001 when `bufferedAmount` minus the replay bytes not yet flushed passes 8 MiB.
  - Ping every 20 s; terminate if no pong in 10 s. Sends `hb` (with the hub's last `seq`) after 15 s with nothing sent.
- `server/src/sync/upgrade.ts` (new): `handleSyncUpgrade(req, socket, head, deps)`:
  - Auth as `/api/rpc` (`readSessionToken`, `validateSession`), then 0.4's Origin rule for a cookie session.
  - `ConnectQuery.safeParse(Object.fromEntries(url.searchParams))`; failure answers `HTTP/1.1 400` and destroys.
  - Account not initialised yet (`deps.accountReady()` false): `HTTP/1.1 503` with `Retry-After: 5` ([04](../04-sync-channel.md) §4). `accountReady` is `watchState.isLoggedIn && watchState.isFriendsLoaded` after the first `runInitFriendsListFlow` has completed, tracked by a one-shot watcher in `server/src/session.ts` (new export `whenAccountInitialised()`).
  - Caps: 32 connections in all, 8 per session `jti`; over either, `503`.
  - Accepts the upgrade, then closes with 4002 and a `ProtocolCloseReason` when `protocol !== PROTOCOL` (`client: 'newer' | 'older'`).
  - A new connection with the same `client` id closes the old one with 4004.
  - Tags the socket with the session's `jti` and `exp`. Needs a new export in `server/src/http-auth.ts`, `readSessionClaims(handle, token)` returning `{ jti, exp }` or null (today only `validateSession` exists, `:196-206`). Closes with 4005 when `destroySession` revokes that `jti` (an event 0.4's revocation code emits; add it if absent) or when `exp` passes.
- `server/src/sync/pipeline-tap.ts` (new): takes over the tap in `server/src/pipeline-relay.ts` (the `WebSocket` subclass that adds one `message` listener). It publishes each frame as `{ t: 'vrc', raw }` on the hub. The listener is added in the constructor, before `websocket.js` assigns `.onmessage`, so the frame is published before the server handles it ([04](../04-sync-channel.md) §3). It also records each socket's close code, and on the `open` of a socket that follows a close with a code other than 1000 or 1001 it calls `hub.onResyncNeeded('pipeline')`, which sends `{ t: 'resync', reason: 'pipeline' }` to every live session ([04](../04-sync-channel.md) §4.3). `pipeline-relay.ts` keeps its `EventEmitter` for `/api/stream` until P2-06.
- `server/src/session.ts`: `superviseSession` (`:267`) calls `hub.onResyncNeeded('pipeline')` after a re-sign-in once the friends list has loaded again (not on the first sign-in). Passed in as an option, so the module does not import the hub.
- `server/src/session.ts` and `server/src/shims/webapi.ts`: a client that signs the server in is not kept waiting ([04](../04-sync-channel.md) §4). When a client's proxied `GET auth/user` succeeds (`#observe`, with `currentCaller()` not `SERVER_CALLER`) while the server's stores are signed out, the shim calls a new `restoreNow()` export, which runs the server's restore at once and makes `scheduleSessionRestoreRetries`'s next delay start again from its first value (`RETRY_DELAYS_MS`, `:146`) instead of waiting up to `RETRY_STEADY_STATE_MS` (`:147`). Concurrent calls share one restore.
- `server/src/http-server.ts`: `handleUpgrade` (`:678-712`) routes `/api/sync` to `handleSyncUpgrade`. `/api/stream` and `/api/agent` stay. `closeSockets` (`:720-733`) closes sync sessions with 4003 (not 1012). `createHttpServer` takes the hub as an option and returns `syncClientCount`.
- `server/src/cli.ts` `serve` (`:710-781`): create the hub, pass it to `createHttpServer`, `installPipelineTap(hub)` (in `server/src/globals.ts:745`'s place, so the tap still wraps the User-Agent polyfill), and `superviseSession(stores, handle, { onReSignIn })`. The shutdown message prints sync clients too.
- `server/test/harness/scripted-client.ts` (0.11a): add `connectSync({ protocol, client, epoch, after })`, a frame log, `dropAfter(n)`, `stopReading()` (pause the socket) and `hbSeen()`.

**Tests.**

- `server/test/sync/replay-buffer.test.ts` (new): trims by age, count and bytes; `slice` after a rolled-past `seq` is `null`.
- `server/test/sync/hub.test.ts` (new): `seq` rises by one across types and never for `resync`/`hb`; one `JSON.stringify` per publish (spy); `resumePlan` cases: wrong epoch, rolled past, over 4 MiB, exact boundary, empty gap.
- `server/test/sync/client-session.test.ts` (new), against a fake socket with a settable `bufferedAmount`: replay waits for drain below 1 MiB; live messages queue behind the replay in order; slow-consumer close at 8 MiB ignores unflushed replay; `hb` after 15 s idle carries the last `seq`; ping timeout terminates.
- `server/test/sync/upgrade.test.ts` (new), through `createHttpServer` on a free port (as `server/test/rpc-seam-contract.test.ts` does): 401 without a session; 400 on a malformed query; 503 with `Retry-After` before `accountReady`; 4002 with `newer`/`older` and the server's `MAJOR.MINOR`; 33rd connection and 9th per session refused with 503; 4004 on a second connection with the same client id; 4003 from `closeSockets`; 4005 after `destroySession`; a cookie upgrade with a foreign `Origin` refused (0.4).
- `server/test/session-retry.test.ts`: with the stores signed out and the retry loop at its steady delay, a client's successful proxied `auth/user` starts one restore at once, and `/api/sync` accepts the client after that restore, not after the retry period.
- `server/test/sync/pipeline-tap.test.ts` (new): a frame reaches `hub.publish` before the socket's `onmessage`; a reopen after close code 1006 triggers `resync`, after 1000 it does not.
- `server/test/sync/resume.property.test.ts` (new): the **resume property** of [09](../09-tests.md) §4, server half: for any disconnect point inside the window and any publish pattern, the scripted client's received `seq`s after resume are exactly the missing ones, once each, or it gets `resumed: false`.
- **S11** turns from `test.fails` to `test` (scripted client stops reading; closed with 4001; server heap growth bounded). S35's server half (`resumed: false` for an oversize gap) is asserted here; the "no loop" half turns in P2-05.
- Coverage floor: `'server/src/sync/**': { lines: 80, branches: 80 }` in `scripts/coverage.mts`.

**Docs.**

- AGENTS.md §1 architecture box: "HTTP RPC + WS fan-out" becomes "HTTP RPC + sync hub (`/api/sync`)". §1 "Repository layout": `server/src/sync/`.
- `server/README.md`: endpoint list gains `/api/sync` (WebSocket, session-authenticated) next to `/api/stream`, which "remains until the clients move" (removed in P2-06).
- Header comments for the four new modules, citing [04](../04-sync-channel.md).

**Release / rollout.** MINOR. Additive: no client uses `/api/sync` yet. Rollback: redeploy the previous image.

**Done when.**

- [ ] Common checklist; `server/src/sync/**` at 80%.
- [ ] Boot check: `VRCX_DATABASE=<tmp> pnpm run server -- migrate --create`, then `serve` until "Serving on"; a scripted `wscat`-style connect to `/api/sync?protocol=1&client=abcdefgh` with a session receives `hello`.
- [ ] S11 is an ordinary test and passes in `integration.yaml`.

---

### P2-03 `config` and `observed` messages, relay policy

- **Spec tasks:** 2.5 ([04](../04-sync-channel.md) §2, §2.1; [05](../05-commit-gate.md) §6).
- **Depends on:** P2-02; 0.1c (config read function and server-only keys).

**Changes.**

- `server/src/config-sync.ts`: `configChangeFrame` becomes `configMessage(request, by)`, returning a `Config` message body for `hub.publish`, or null. Rules ([04](../04-sync-channel.md) §2.1, [13](../13-access-control.md) §4.2–§4.3):
  - client writes only (as today); a server-only key is never published; the value comes from `rpc-access.ts`'s config read function, not from the request; `savedCredentials` is published with no `value`; a value over 64 KiB is left out; `DERIVED_KEY_PREFIXES` stays;
  - `removed: method === 'remove'`; `version: 0`, meaning unversioned, until 3.5 ([04](../04-sync-channel.md) §2); `by` from `X-Vrcx-Client`.
  - `CONFIG_CHANGED_TYPE` is kept until P2-06 for `/api/stream`.
- `server/src/http-server.ts`: `requestOptions.onConfigWrite` (`:534-547`) publishes on the hub as well as sending the legacy frame to `streamClients`. The hub sends to every session; the client drops messages whose `by` is its own id.
- `server/src/group-instance-relay.ts`: unchanged. `http-server.ts`'s `groupInstanceRelay.on('update')` (`:631-640`) also publishes `{ t: 'observed', kind: 'groupInstances', items: [payload], by: null }`. The `lastGroupInstancesFrame` replay stays for `/api/stream` only; sync clients load group instances on resync (P2-05 and P2-09; [04](../04-sync-channel.md) §7.4, "Group instances").
- `shared/protocol/relay-policy.ts` (new): two explicit lists from [05](../05-commit-gate.md) §6. `RAW_TYPES` (26 labels) and `DERIVED_TYPES = ['notification']`, plus `DERIVED_FROM_3_4 = ['notification']`: a derived type still relayed raw until task 3.4 builds its message ([05](../05-commit-gate.md) §6, "`notification` between tasks 2.5 and 3.4"). Exports `relayPolicy(type)`, which answers `raw` for a type in either `RAW_TYPES` or `DERIVED_FROM_3_4`.
- `server/src/sync/pipeline-tap.ts`: parses `type` from the raw frame (`JSON.parse`, guarded) and publishes every type whose policy is `raw` as `vrc`, `notification` included, so clients keep upstream's handler and its automatic replies until phase 3 (P3-06 builds the derived message and empties `DERIVED_FROM_3_4`). An unknown type is published as `vrc` and logged once, so a new upstream type is never silently dropped at run time; the contract test below is what fails.
- Decision P2-Q1 (§4) is taken before this PR. The plan follows the recommendation, raw until 3.4. If the owner chooses derived in phase 2 instead, this PR also adds the hook P3-06 describes (a wrapper around the server's `notificationStore.handlePipelineNotification`, installed in `server/src/app.ts`, that publishes `{ t: 'notification', json: content }` after the server's handling) and P2-05 wires `applyNotification`.

**Tests.**

- `server/test/contracts/relay-policy.test.ts` (new, with 0.12's parser helpers): reads the `case` labels of `handlePipeline` in `vrcx/src/services/websocket.js` (`:186`, 27 today); fails on a label in neither list, a listed type that is no longer a label, or no function or no labels found ([09](../09-tests.md) §3).
- `server/test/config-sync.test.ts`: rewritten for `configMessage`: server-only key not published (every key on 13's list); `savedCredentials` without `value`; a value over 64 KiB omitted; a `remove`; `undefined` value omitted; derived prefix skipped; the value equals the read function's output, not the request's.
- `server/test/sync/pipeline-tap.test.ts`: a `notification` pipeline frame is published as `vrc` while it is in `DERIVED_FROM_3_4`, and no `notification` message is published.
- `server/test/group-instance-relay.test.ts`: also asserts the `observed` publish.

**Docs.**

- AGENTS.md §6.2: "`handlePipeline` gained event types? Forward them on the client stream" becomes "the relay-policy test names the new type; decide raw or derived in `shared/protocol/relay-policy.ts`".
- `docs/known-limitations.md:7` (settings sync): "relayed on `/api/stream`" becomes "published as a `config` message on `/api/sync`"; the redaction of `savedCredentials` is mentioned.
- No release-note line for automatic replies: they move to the server in phase 3 (P3-06).

**Release / rollout.** MINOR. `/api/stream` behaves as before; the new messages reach only sync clients, of which there are none until P2-05. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] Relay-policy test fails when a label is removed from both lists (checked by hand once, then reverted).

---

### P2-04 `shared/link`: state machine, browser transport, WebSocket stand-in

- **Spec tasks:** 2.3, first half ([04](../04-sync-channel.md) §5, §6, §6.1; [08](../08-structure-and-tooling.md) §2).
- **Depends on:** P2-00 (recorded), P2-01, P2-02, P2-03.

**Changes.** All new, under `shared/link/`. No import from `vrcx/` or `server/` (dependency-cruiser enforces).

- `actions.ts`: the `LinkActions` type the shims inject. Phase 2 members: `applyVrcFrame(raw)` (delivers to the stand-in), `applyConfig(message)`, `applyObserved(message)`, `applyNotification(json)` and `applyNotice(message)` (both unused until phase 3, which sends their messages), `setPipelineConnected(boolean)` (drives `wsState.connected`), `isSignedIn()`, `onStateChange(state)`, `interimCatchUp()` (replaced in P2-09), `toast(level, text)`. P2-09 and P2-11 add the resync and retry members.
- `transport.ts`: `LinkTransport` interface: `open(query): void`, `close(code?)`, events `open`, `message(text)`, `close(code, reason)`; `ack(bytes)` (no-op in the browser); `rpc(request, headers, { timeoutMs })` returning `{ kind: 'reply', status, body } | { kind: 'refused' } | { kind: 'unknown', error }`.
- `transport-browser.ts`: native `WebSocket` to `${origin}/api/sync?...` (cookie), and `fetch('/api/rpc')` with `credentials: 'same-origin'`. `TypeError` from `fetch` maps to `unknown` (a browser cannot tell refused from lost, [03](../03-guarantees.md) §5.1).
- `link.ts`: `createLink({ transport, actions, clientId, validate, timers })`:
  - States `connecting`, `connected`, `reconnecting`, `resyncing`, `versionMismatch`; reported through `actions.onStateChange`.
  - Connect with `protocol`, `client`, and `epoch`/`after` once known.
  - On `hello`: protocol mismatch is handled as 4002. `resumed: true` continues; `resumed: false` on a later connection, and a `resync` message, call `actions.interimCatchUp()` in this PR (today's behaviour: upstream's catch-up refresh, now run once per gap instead of on every reconnect). The first connection does nothing extra: the sign-in loads state.
  - Gap check: every replicated message's `seq` is `last + 1`, and `hb.seq` equals `last`; otherwise close and reconnect with `after` ([04](../04-sync-channel.md) §4.3).
  - Silence: reconnect after 45 s with no frame. Back-off 1 s doubling to 10 s with ±20% jitter, reset on `hello`.
  - Close codes: 4001/4004 reconnect (4004 only if this tab is still the newest; otherwise stop), 4002 enters `versionMismatch` and calls `actions.onProtocolMismatch(reason)`, 4003 reconnects with back-off, 4005 stops and calls `actions.onSessionEnded()`.
  - Dispatch by `t` to the actions; `config` and `observed` with `by === clientId` are dropped.
  - `validate`: when true (development builds), each frame is parsed with `ServerMessage` from `shared/protocol/messages.ts`, imported dynamically so production bundles leave `zod` out of the link's chunk.
- `stand-in.ts`: `createPipelineStandIn(link)`: a class with `onopen`, `onclose`, `onerror`, `onmessage`, `readyState`, `close()`, installed by the shims as `window.WebSocket` for the sentinel URL only (any other URL gets the native constructor, as `client-desktop/shims/pipeline-relay.ts:56-58` does). It opens once (`readyState = 1`, `onopen()` on the next microtask) and never closes on its own, so `websocket.js`'s reconnect and catch-up (`:75-100`) never run. `close()` from upstream (logout, `reconnectWebSocket`) marks it closed and calls `onclose` with 1000, as a real socket would. Frames that arrive before a stand-in is open are held, bounded by 60 s and 16 MiB; past that the hold is dropped and a flag asks for a resync once the stand-in opens ([04](../04-sync-channel.md) §6.1).
- `rpc.ts`: `link.rpc(target, method, args)`: one attempt, codec from `shared/protocol/codec.ts`, `X-Vrcx-Client`. Retries come in P2-11. In `versionMismatch` it rejects at once without sending ([04](../04-sync-channel.md) §5).

**Tests.** New, under `server/test/link/`, with a fake transport and fake timers:

- `link-state.test.ts`: connect query; resume with epoch and `after`; `resumed: false` calls `interimCatchUp` once; first `hello` does not; back-off sequence and reset; 45 s silence reconnects; each close code's behaviour; 4002 rejects later RPCs without sending.
- `link-gap.test.ts`: a skipped `seq` closes and reconnects with the right `after`; an `hb` whose `seq` is ahead does the same; duplicates are not re-dispatched.
- `stand-in.test.ts`: opens once; never fires `onclose` on a transport reconnect; upstream `close()` fires `onclose(1000)`; non-sentinel URLs get the native constructor; pre-open hold delivers in order, and past its bounds drops and flags a resync.
- `link-dispatch.test.ts`: each `t` reaches its action; own-`by` messages dropped; `validate: true` rejects a malformed frame with a logged error, not a throw.
- **Resume property**, client half ([09](../09-tests.md) §4): for any disconnect point and any replay the fake hub serves, the actions receive every `seq` once, in order.
- Coverage: `shared/link/**` is not a folder 08 §5 names for a higher floor; the 70% changed-lines rule applies.

**Docs.** Header comments in each module, citing [04](../04-sync-channel.md) §6 and the injection rule of [08](../08-structure-and-tooling.md) §2.

**Release / rollout.** MINOR by the `shared/**` rule, though nothing uses the link yet. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] dependency-cruiser reports no import from `shared/link` into `vrcx/` or `server/`.

---

### P2-05 Web client on the link

- **Spec tasks:** 2.3, second half.
- **Depends on:** P2-04. The 0.1c PR (server answers `GET <endpoint>/auth` itself).

**Changes.**

- `client-web/shims/link-actions.ts` (new): builds `LinkActions` from upstream modules. This is a client seam shim, so it may import `vrcx/src/**`:
  - `applyVrcFrame`: the stand-in's `onmessage({ data: raw })`;
  - `setPipelineConnected`: `wsState.connected = value` (`src/services/websocket.js:37-41`);
  - `applyConfig`: adapts to `handleConfigFrame` (`client-web/shims/config-sync.ts:72`) as `{ key, method: removed ? 'remove' : 'set', value }`, applied unconditionally while `version` is 0;
  - `applyObserved` for `groupInstances`: `handleGroupUserInstances({ json: items[0] })` (`src/coordinators/groupCoordinator.js:1130`), the logic moved from `client-web/shims/stream-frames.ts:20-30`;
  - `applyNotification`: a stub that logs an unexpected message; P3-06 makes it call `notificationStore.handleNotification({ json, params: { notificationId: json.id } })` (or this PR does, if P2-Q1 chose derived in phase 2);
  - `interimCatchUp`: `notificationStore.refreshNotifications()`, `friendStore.refreshFriends()`, and a group-instances load (`groupRequest.getUsersGroupInstances()` then `handleGroupUserInstances`, as `src/stores/updateLoop.js:85-89` does), only while `watchState.isLoggedIn && watchState.isFriendsLoaded`;
  - `isSignedIn`, `toast` (vue-sonner), `onProtocolMismatch` (reload the page: the server serves its own bundle), `onSessionEnded` (back to the TOTP form, as a 401 does today).
- `client-web/bootstrap.ts`: `installGroupInstanceRelayTap()` (`:59-101`) and the `AppDebug.websocketDomain = …/api/stream` line (`:44`) are replaced by `installLink()`: create the browser transport and the link with `clientId` from `rpc-client.ts`, install the stand-in, set `AppDebug.websocketDomain` to the stand-in's sentinel (`vrcx-sync:`), connect after the TOTP session exists. `window.addEventListener('online')` nudges the link's reconnect.
- `client-web/shims/rpc-client.ts`: `rpcCall` delegates to `link.rpc`. `clientId` stays here (the link takes it as an option).
- `client-web/shims/webapi-target.ts`: `Execute` answers a `GET` whose URL ends in `/auth` with `{ Item1: 200, Item2: '{"ok":true,"token":"headless"}' }` without a request ([04](../04-sync-channel.md) §6.1), so `initWebsocket` (`src/services/websocket.js:43-60`) opens the stand-in even while the server is unreachable.
- Removed, because nothing imports them any more (knip would fail): `client-web/shims/stream-reconnect.ts` (still imported by `client-desktop/shims/pipeline-relay.ts` until P2-06, so it is removed there), and the web half of `client-web/shims/stream-frames.ts` (it stays until P2-06 for the desktop). In this PR only `bootstrap.ts` stops importing them.

**Tests.**

- `server/test/web-bootstrap.test.ts`: the bootstrap installs the link and the stand-in, not the tap; `websocketDomain` is the sentinel.
- `server/test/link/web-actions.test.ts` (new, with `vi.mock` of the upstream modules as `server/test/stream-frames.test.ts:22-23` does): each action calls the named upstream function; `interimCatchUp` does nothing while signed out; `/auth` answered locally with no RPC.
- `server/test/install-globals.test.ts`: `window.WebApi.Execute` for `/auth` makes no RPC.
- Headless client (0.11b) switched to the link for its web profile. **S35** turns to `test` (one resync on an oversize gap, no reconnect loop). **S12** stays `test.fails` until P2-09 (resync is still the interim catch-up).

**Docs.**

- AGENTS.md §4 seam table, row "Pipeline WS", web client column: "`shared/link` over `/api/sync`; upstream's socket is a stand-in that never closes (`shared/link/stand-in.ts`), installed by `client-web/bootstrap.ts`".
- README "What this fork adds", Architecture, browser-client bullet: "kept in sync with the server over one event stream that resumes after a short disconnect without reloading".

**Release / rollout.** MINOR (the web bundle ships with the server). The desktop still uses `/api/stream`. Rollback: redeploy; the bundle goes back with the server (0.6).

**Done when.**

- [ ] Common checklist.
- [ ] By hand: `pnpm run dev-web` against a local `serve`; sign in; a friend's change shows; stop and start `serve`; the page stays signed in and catches up; the Groups sidebar fills within seconds of the reconnect.
- [ ] S35 passes in `integration.yaml`.

---

### P2-06 Electron transport, desktop on the link, version gate; `/api/stream` removed

- **Spec tasks:** 2.4, including the removal of `/api/stream` and the three stream shims once both clients are on the link ([10](../10-delivery-plan.md) §2 item 2.4).
- **Depends on:** P2-05.

**Changes.**

- `overlay/src-electron/serverConnection.js`:
  - Replaces the stream relay (`streamSocket`, `closeStreamSocket`, `vrcx-stream-connect`, `vrcx-stream-close`, `:60-70`, `:310-372`) with a sync relay: `ipcMain.on('vrcx-sync-connect', (_e, query))` opens `${serverUrl}/api/sync?${query}` with `Authorization: Bearer`, forwards each text frame as `webContents.send('vrcx-sync-event', { type: 'message', data })`, and `open`/`close` events with code and reason. Passes strings only; loads no shared fork code ([04](../04-sync-channel.md) §6).
  - Backpressure: counts bytes sent and not acknowledged; `ipcMain.on('vrcx-sync-ack', (_e, bytes))` subtracts. Past 8 MiB, `ws.pause()`; below 4 MiB, `ws.resume()` ([04](../04-sync-channel.md) §6). A renderer reload resets the count.
  - Version gate (2.4, [04](../04-sync-channel.md) §5): before opening `/api/sync`, compares `app.getVersion()`'s first two parts with the server's `serverVersion` from `/api/update-info` (the response `forkUpdater.js:295-307` already fetches; cache it in `serverConnection.js` via a new `setServerVersion(info.serverVersion)` the updater calls, and refetch with the same 5 s timeout when stale). Desktop newer: sends `{ type: 'versionMismatch', client: 'newer', serverVersion }` and does not connect, and `vrcx-rpc` (`:984-1012`) answers `{ ok: false, error: 'versionMismatch' }` without a request. Unreachable: connect and rely on 4002.
  - `vrcx-rpc` also forwards an `X-Vrcx-Request` header when given (used from P2-11) and returns `{ httpStatus, body }` or `{ transportError: 'refused' | 'unknown', error }`, classifying `ECONNREFUSED`, `ENOTFOUND` and `EAI_AGAIN` in `err.cause` (the unwrapping `describeFetchError` already does, `:116`) as `refused`.
- `patches/split-seams/desktop-client-connects-to-server.patch` rewritten (not added to), per [10](../10-delivery-plan.md) §6.1: `streamConnect`, `streamClose`, `onStreamEvent` (`src-electron/preload.js:88-93`) become `syncConnect(query)`, `syncClose()`, `syncAck(bytes)`, `onSyncEvent(callback)`. Edit the commit in `vrcx/`, `pnpm run vrcx:export`; the patch message keeps its intent and names the sync relay.
- `shared/link/transport-electron.ts` (new): the `LinkTransport` over `window.vrcxDesktopAgent.syncConnect`/`onSyncEvent`/`syncAck`/`rpc`. Acknowledges each frame's byte length after dispatch.
- `client-desktop/shims/link-actions.ts` (new): reuses `client-web/shims/link-actions.ts`'s builders and adds the desktop's `onProtocolMismatch` (older desktop: open the fork updater's "update available" path; newer: a persistent dialog "This app is newer than the server: install the matching version by hand", with the server's version) and `onVersionMismatch` from the main-process gate.
- `client-desktop/shims/install-globals.ts`: `installPipelineRelay()` (`:47`) becomes `installLink()` with the Electron transport and the same stand-in.
- `client-desktop/shims/agent-rpc.ts`: `rpcCall` delegates to `link.rpc`.
- `client-desktop/shims/webapi-target.ts`: answers `/auth` locally, as the web shim does.
- Removed (unused now): `client-desktop/shims/pipeline-relay.ts`, `client-web/shims/stream-reconnect.ts`, `client-web/shims/stream-frames.ts`, `server/test/stream-reconnect.test.ts`, `server/test/stream-frames.test.ts`.
- Server: `/api/stream` removed from `server/src/http-server.ts` (`isStream`, `streamClients`, the legacy config frame and `lastGroupInstancesFrame`, `:534-547`, `:606-641`, `:685-708`); `server/src/pipeline-relay.ts` deleted (the tap lives in `server/src/sync/pipeline-tap.ts`); `CONFIG_CHANGED_TYPE` removed from `server/src/config-sync.ts`. `/api/agent` stays.

**Tests.**

- `server/test/link/electron-transport.test.ts` (new): with a fake `vrcxDesktopAgent`: frames dispatched and acknowledged by byte length; `versionMismatch` event enters the state and rejects RPC without sending; `transportError: 'refused'` maps to `refused`.
- `server/test/electron-sync-relay.test.ts` (new, beside `server/test/session-retry.test.ts`, loading `overlay/src-electron/serverConnection.js` with mocked `electron` and `ws` as existing overlay tests do): pause at 8 MiB unacknowledged, resume below 4 MiB; no connect when the server's `MAJOR.MINOR` is older; connect when `/api/update-info` fails.
- `server/test/install-globals.test.ts`: the desktop installs the link, not the relay.
- `server/test/http-server.test.ts`: an upgrade to `/api/stream` is destroyed like any unknown path.
- A hand-driven smoke test of the AppImage in `client-desktop.yaml` (it runs on `shared/**` changes since P2-01).

**Docs.**

- AGENTS.md §4 seam table, "Pipeline WS", desktop column: "`shared/link` with the Electron transport; `src-electron/serverConnection.js` holds the `/api/sync` socket (bearer token) and relays strings with a bounded queue". Remove the `pipeline-relay.ts` text.
- AGENTS.md §1 "Who owns what" and the `/api/stream` mentions elsewhere in AGENTS.md; `server/README.md:118` ("`/api/stream` has no pipeline events until you log in" becomes "`/api/sync` refuses clients with 503 until the server has signed in to VRChat").
- `client-desktop/README.md` if it names the stream relay.
- `patches/README.md` is unchanged (topic list), the patch message changes.

**Release / rollout.** MINOR. Release notes, as for every MINOR of this plan ([10](../10-delivery-plan.md) §5): after a server rollback a desktop must be downgraded by hand, and from this release it says so itself. Rollback: redeploy the previous image; a desktop of this release then shows "newer than the server".

**Done when.**

- [ ] Common checklist; `pnpm run vrcx:check` after the export.
- [ ] `pnpm run build-electron` and the Windows bundle check (`node scripts/check-client-bundle.ts` on the web bundle) pass.
- [ ] By hand on Windows and Linux: the desktop connects, shows live friend changes, survives a server restart, and a desktop built at a higher MINOR against an older server shows the downgrade message and makes no RPC (server log shows none).
- [ ] `grep -rn "api/stream" server client-web client-desktop overlay` finds only comments that say it was removed, or nothing.

---

### P2-07 Resync flag, `resync-alert-mute` hook, alert-sink scan, backfill skip

- **Spec tasks:** 2.6, first part ([04](../04-sync-channel.md) §7.1 steps 4 and 6; [10](../10-delivery-plan.md) §6.1).
- **Depends on:** P2-01 only (no link dependency); 0.12's scan helpers. Can run in parallel with P2-02 to P2-06.

**Changes.**

- `overlay/src/shared/utils/resyncState.js` (new overlay file): `isResyncing()`, `setResyncing(value)`. Plain module state, read at call time. JavaScript, as `overlay/` is.
- `patches/fork-hooks/resync-alert-mute.patch` (new): in `src/stores/notification/index.js`, an import of `isResyncing` and one condition in each of `playNotyAlarm` (`:867`, beside `:868`'s `isFriendsLoaded` check) and `playNoty` (`:886`, beside `:887`): `if (isResyncing()) return;` as its own early-return line above the existing check, so upstream's lines are not re-indented (invariant 7). Made as a commit in `vrcx/` on `fork/patched`, placed after the six patches that already touch the file, then `pnpm run vrcx:export`. Commit message (intent, invariant 6): clients rebuild their state after a gap without raising alerts for old events; why a patch: both functions are closures inside the store's setup and are called directly, so no alias or overlay can reach them ([04](../04-sync-channel.md) §7.1 step 4).
- `overlay/src/stores/notification/gameLogNotifications.js`: `backfillNotificationsFromGameLog` (`:96`) returns at once while `isResyncing()` ([04](../04-sync-channel.md) §7.1 step 6). No patch.
- `client-web/shims/link-actions.ts`: `setResyncing` action wired to `resyncState.js`.

**Tests.**

- `overlay/src/shared/utils/__tests__/resyncState.fork.test.js` (new): set, clear, default false.
- `overlay/src/stores/notification/__tests__/resyncAlertMute.fork.test.js` (new): with the store set up as upstream's tests do, `playNoty` and `playNotyAlarm` raise nothing while the flag is set and behave as before when it is clear.
- `overlay/src/stores/notification/__tests__/gameLogNotifications.fork.test.js`: backfill skipped while resyncing.
- `server/test/contracts/alert-sinks.test.ts` (new, 0.12 helpers, parser not regex; [09](../09-tests.md) §3 "Alert sinks"): every call to `playNotificationAlarm`, `flashWindow`, `speak`, `playNotyTTS` and the overlay dispatch in `src/stores/notification/**` sits inside `playNotyAlarm` or `playNoty`; both functions contain the `isResyncing()` condition. Fails on a sink outside them, a missing function, a missing condition, or no sink found. Before writing the sink list, confirm the overlay dispatch's name in the current `index.js`.

**Docs.**

- AGENTS.md §6.2 checklist: "Upstream changed `playNoty`, `playNotyAlarm`, or how alerts reach a sink? Re-read `resync-alert-mute` even if it applies" ([10](../10-delivery-plan.md) §6.2 "Hooks to re-read").
- `patches/README.md`: no topic change (`fork-hooks` exists).

**Release / rollout.** MINOR (the patch changes a store the server also loads; on the server the flag is never set, so no behaviour changes there). Rollback: redeploy.

**Done when.**

- [ ] Common checklist; `pnpm run vrcx:check`; `node scripts/check-upstream-format.mts` (the patch's lines).
- [ ] `pnpm run vrcx:which src/stores/notification/index.js` lists seven patches.
- [ ] Removing the condition from `playNoty` by hand fails the alert-sink test.

---

### P2-08 Table reload and its drift test

- **Spec tasks:** 2.6, second part ([05](../05-commit-gate.md) §3.5; [09](../09-tests.md) §3 "Router reload").
- **Depends on:** P2-01; 0.12's scan helpers. Parallel with P2-02 to P2-07.

**Changes.**

- `client-web/shims/table-reload.ts` (new; the desktop imports it too, as it already imports `client-web/shims/*`): `reloadFeedTable()` and `reloadGameLogTable()`. Each reads the same store state the upstream loader reads (filter, VIP flag, search, date range, excluded users) and calls the same database method with the same arguments, then assigns the result as the loader does:
  - feed: `lookupFeedDatabase(filter, vipList, undefined, excludedUserIds)` or `searchFeedDatabase(...)` (`src/stores/feed.js:144-170`), without the filter-setting writes at `:145-147`;
  - game log: `lookupGameLogDatabase(filter, vipList)` or `searchGameLogDatabase(...)` (`src/stores/gameLog/index.js:387-410`), setting `isFriend` and `isFavorite` before assigning, without the writes at `:388-389`.
  - A comment names the upstream lines it copies.
- `shared/link/actions.ts`: `reloadTable(table: 'feed' | 'gameLog')` member; wired in both `link-actions.ts`.

**Tests.**

- `server/test/contracts/router-reload.test.ts` (new): parses `feedTableLookup` and `gameLogTableLookup` and the two reload functions; extracts each `database.*` call with its argument expressions (followed through locals); fails when they differ, when a function is not found, or when no call is found.
- `server/test/link/table-reload.test.ts` (new): with mocked stores and a recording `database`, each reload calls the expected method and writes no config key.

**Docs.** Header comment of `table-reload.ts` naming [05](../05-commit-gate.md) §3.5 and the drift test.

**Release / rollout.** MINOR: `client-web/**` alone would be a PATCH (`server/scripts/release-plan.ts:109-110`), but the `shared/link/actions.ts` change makes it MINOR. Bundled into phase 2's MINOR. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] Changing an argument in the copy fails the drift test.

---

### P2-09 Resync procedure

- **Spec tasks:** 2.6, third part ([04](../04-sync-channel.md) §7).
- **Depends on:** P2-06, P2-07, P2-08; P2-00 passed (or its fallback recorded).

**Changes.**

- `shared/link/resync.ts` (new): `runResync(link, actions, { form })`, the steps of [04](../04-sync-channel.md) §7.1 in order:
  1. Hold `vrc`, `observed`, `row`, `changed`, `notification`, `notice`, `config` (bounds 60 s and 16 MiB; on overflow drop and restart). `actions.setResyncing(true)`.
  2. `actions.waitForOutbox()`: returns at once in phase 2 (no outbox; phase 4 fills it).
  3. `actions.rereadConfig()`: re-reads each cached key, compares with the cached value, passes each difference to `handleConfigFrame`.
  4. (Mute: set in step 1.)
  5. Reload, by form. Records the `seq` of the last received message when the step starts.
     - Full form: `actions.reloadCurrentUser()`, then `actions.runInitFriendsListFlow()` with `AppDebug.dontLogMeOut` set and restored by the shim; failure is `actions.isFriendsLoaded() === false` after the call; retried with back-off.
     - Desktop form (`actions.isGameRunning()` true at start): `reloadCurrentUser`, `refreshFriends`, then the flow's later steps and the safe `isFriendsLoaded` loaders (§7.4).
     - Both: the `isLoggedIn` loaders marked "call" in §7.4 (`initFavorites`, `initUserGroups`, `runRefreshPlayerModerationsFlow`, `getInstanceJoinHistory`, `getAvatarHistory`), and the group-instances load, only while `isFriendsLoaded` is true ([04](../04-sync-channel.md) §7.4, "Group instances"). `getAvatarHistory` (`src/coordinators/avatarCoordinator.js:181`) passes the signed-in user's id and the default `limit`, so 0.1a's type checks on it pass.
  6. `reloadTable('feed')`, `reloadTable('gameLog')`, `initFriendLogHistoryTable`, `initNotifications` (its backfill is skipped by the flag).
  7. Deliver held messages in order: drop `vrc` and `observed` at or before the recorded `seq`; deliver all `row`, `changed`, `notification`, `notice`; `config` only if newer (version 0 is always delivered until 3.5). Then `setResyncing(false)`.
  - While signed out (`!actions.isSignedIn()`: the Login page, the 2FA prompt, the start-up auto-login), a resync re-reads the settings (step 3), delivers the held `config` messages, drops every other held message and runs nothing else; it never calls `runInitFriendsListFlow`. The sign-in loads the rest ([04](../04-sync-channel.md) §7).
  - A failed resync retries with back-off; the client stays signed in.
- `shared/link/link.ts`: `interimCatchUp` is removed; `resumed: false` (including the first connection when signed in), the `resync` message and the pre-open hold's overflow call `runResync`.
- `client-web/shims/link-actions.ts` and `client-desktop/shims/link-actions.ts`: the new actions, importing the named upstream functions ([04](../04-sync-channel.md) §7.3–§7.4). `isGameRunning` is `useGameStore().isGameRunning` on the desktop and `false` on the web.
- `client-web/shims/resync-loaders.ts` (new): the §7.4 table as data, each entry `{ file, line, flag, decision: 'call' | 'covered' | 'skip', reason, run? }`, used by both the resync and the contract test.

**Tests.**

- `server/test/link/resync.test.ts` (new), recording fakes for every action: step order; desktop form never touches `isFriendsLoaded`; full form sets and restores `dontLogMeOut`; failure detected by `isFriendsLoaded` false and retried; hold drops `vrc`/`observed` at or before the recorded `seq` and delivers the rest; overflow restarts once; signed out re-reads the settings, delivers only held `config` messages and calls no loader; the group-instances load runs only while `isFriendsLoaded`; flag cleared after delivery.
- `server/test/contracts/login-loaders.test.ts` (new, 0.12 helpers; [09](../09-tests.md) §3 "Login loaders"): every `watch` in `src/**` whose source reads `isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded` is in `resync-loaders.ts`'s table; fails on a missing watcher, a stale entry, or no watchers found.
- Headless client: **S12** and **S29** turn to `test`.

**Docs.**

- AGENTS.md §4 seam table, "Pipeline WS": "after a gap the client resumes, or rebuilds quietly with the resync of `shared/link/resync.ts`".
- AGENTS.md §6.2: "Upstream added a `watch` on `isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded`? The login-loaders test names it; decide call, covered or skip in `client-web/shims/resync-loaders.ts`."
- README "What this fork adds", browser and desktop bullets: "after a server restart the clients catch up quietly, without logging out and without a burst of old alerts; a desktop in a game keeps its instance and player list".
- `docs/known-limitations.md`: in phase 2 a server pipeline reconnect still makes every client resync (removed in phase 3).

**Release / rollout.** MINOR. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] S12 and S29 pass in `integration.yaml`.
- [ ] By hand, desktop mid-game: restart the server; the player list, `photonLobby` and `lastAvatar` are unchanged; no toast burst (the SP3 checklist, now with the real code).

---

### P2-10 Request record on the server, `request.status`

- **Spec tasks:** 2.7, server half ([04](../04-sync-channel.md) §10; [03](../03-guarantees.md) §5, §5.1, §5.2; [07](../07-database-worker.md) §3.3, §7; [appendix B](../appendix-b-schemas.md) §3.1, §4).
- **Depends on:** P2-01; phase 1 (1.1, 1.4); SP7 passed or fallback chosen.

**Changes.**

- `server/src/db/rpc-request.ts` (new, in `db/` because it owns a table): creates `rpc_request` (`id TEXT PRIMARY KEY, digest TEXT, state TEXT, status INTEGER, ok INTEGER, reply TEXT, no_body TEXT, created_at INTEGER`) as `cookies` is created (`server/src/cookies.ts:96`). Functions: `recordInTransaction(id, digest, reply)` (called inside the gateway's wrapped write), `recordPending(id, digest)`, `recordDone(id, reply)`, `recordRefused(id)`, `lookup(id)`, `prune(now)` (24 hours, run at start and hourly).
- `server/src/http/rpc-reliability.ts` (new): wraps `dispatchRpc` for `/api/rpc`:
  - Reads `X-Vrcx-Request`. Malformed (not `RequestId`): 400. Absent: dispatched unrecorded and never retried by the link, as today ([04](../04-sync-channel.md) §10; decision P2-Q2, §4).
  - In-flight map keyed by id: a repeat while running awaits the same promise, for reads too.
  - `digest` = SHA-256 of `target`, `method` and the encoded `args` text. A stored row with another digest: `idMismatch`.
  - Stored `done`: the stored reply; `no_body = 'large'` past the 60 s in-memory copy gives `bodyUnavailable`; `doNotStore` gives `doneNoBody`. Stored `pending` with no run in memory: `unknownOutcome`. Stored `refused`: `idMismatch`.
  - New: for a wrapped write (the provisional `user` allow-list, minus maintenance and `feed-dedup` methods, [07](../07-database-worker.md) §3.3), the record is added to the gateway's transaction through the hook 1.4 provides. If SP7's fallback was chosen, or the method is not wrapped (any other `db` or `config` write, the `feed-dedup` methods), `pending` before and `done` after the call's statements settle. A `webapi.Execute` whose `method` is not `GET`: `pending` before, `done` after. Reads and proxied `GET`s: not recorded.
  - Replies over 64 KiB: status and ok stored, body kept in memory for 60 s ([03](../03-guarantees.md) §5.2).
  - Do-not-store list in `server/src/rpc-access.ts` ([13](../13-access-control.md) §4.4.1): `apikeys.create`, and any reply carrying a credential.
- `server/src/rpc.ts`: a `request` target with `status(id, heldFor)` answering `RequestStatusReply`: `done` with `ok`/`status`/`error`, `running` from the in-flight map, `interrupted` for `pending` with no run; with no row, `none` while `heldFor` is under 23 hours (`RECORD_TRUSTED_FOR_MS`, the 24-hour lifetime less an hour for clock adjustments, exported beside `prune`) and `expired` from then on, because the row may have been pruned; both record `refused` ([03](../03-guarantees.md) §5.1). Added to `server/src/rpc-access.ts`'s allow-list from `shared/protocol/access.ts`'s `REQUEST_METHODS`. Gets its scope like every target (07 §3.1).
- `server/src/http-server.ts`: `/api/rpc` (`:1013-1025`) goes through the wrapper. While `gateState` is `pending` or the server is shutting down, `/api/rpc` answers 503 `{ ok: false, code: 'notStarted' }` at once instead of holding (`:548-595`; [04](../04-sync-channel.md) §10). Other routes keep holding.
- `server/src/db-backup.ts`: in the start-up safety copy, `DELETE FROM rpc_request` on the copy after it is taken and before it is compressed.
- `server/src/cli.ts` `serve`: shutdown sets the "shutting down" flag before `closeSockets`.

**Tests.**

- `server/test/db/rpc-request.test.ts` (new, `server/test/helpers/memory-sqlite.ts`): create, record, prune at 24 hours.
- `server/test/rpc-reliability.test.ts` (new), the list of [09](../09-tests.md) §2.2 "RPC record": each `request.status` answer, including `none` then a late arrival refused with `idMismatch`; **after expiry**: a write that committed, its row pruned, asked about with `heldFor` of 25 hours answers `expired`, not `none`; with no row, `heldFor` just under 23 hours answers `none` and exactly 23 hours `expired`; a negative or missing `heldFor` is refused with 400; repeat with another digest; non-UUID id gets 400; reply over 64 KiB repeated inside and after 60 s; do-not-store reply gives `doneNoBody`; a write outside the allow-list (an `addFriendLogHistory` call) is `pending` then `done`, and a repeat that lands between, with the run killed, gets `unknownOutcome`; a running repeat waits; reads are not recorded; `notStarted` before ready.
- `server/test/db-backup.test.ts`: the copy has no `rpc_request` rows.
- Crash cases run in the harness (killed child): **S20** (killed during a wrapped write; after restart the repeat finds the row once) and **S21** (killed during a proxied `POST`; the repeat gets `unknownOutcome`; the fake saw it at most once) turn to `test`. **S19**'s server half passes here; it turns with P2-11.

**Docs.**

- AGENTS.md §6.3: expected schema differences gain `rpc_request` ([10](../10-delivery-plan.md) §5).
- AGENTS.md §1 "Who owns what" or §3: the request record in one line.
- `server/README.md`: the `X-Vrcx-Request` header and `request.status` in the RPC section, and that `/api/rpc` answers 503 while starting.

**Release / rollout.** MINOR. The table is additive; an older server ignores it. No operator step. Rollback: redeploy.

**Done when.**

- [ ] Common checklist; `server/src/db/**` floor (80%, set in 1.1) holds.
- [ ] Against a copy of the real database (AGENTS.md §6.3): `migrate`, `tables`, then `serve`; `rpc_request` is created and pruned.
- [ ] S20 and S21 pass.

---

### P2-11 Request ids and retries in the link

- **Spec tasks:** 2.7, client half ([04](../04-sync-channel.md) §10; [03](../03-guarantees.md) §5.1, §5.2).
- **Depends on:** P2-06, P2-10.

**Changes.**

- `shared/link/rpc.ts`: each call gets `crypto.randomUUID()` as `X-Vrcx-Request`. Per attempt 30 s timeout, none for `maintenance` methods (`vacuum`, `optimize`). Retries on `unknown`/`refused` transport results, timeouts and 5xx, for 60 s, back-off 0.5 s doubling to 5 s. Not retried: 4xx and the codes `unknownOutcome`, `doneNoBody`, `bodyUnavailable`, `idMismatch`, `staleBase`. `notStarted` counts as "did not run".
  - End of window: "not saved" if every attempt was `refused` or `notStarted`; otherwise reject with `unknownOutcome`, toast "may not be saved; checking when the server is back" once, and keep the id.
  - Each kept id keeps the `Date.now()` of its first attempt (the wall clock, which counts while the machine sleeps).
  - On the next `hello`, `request.status(id, heldFor)` for each kept id, `heldFor` being `Date.now()` less that time; `done` ok: "saved"; `done` not ok: "not saved" with the error; `running`: ask again after back-off; `interrupted`: "outcome unknown"; `none`: "not saved"; `expired`: "outcome unknown; check whether the change is there", never "not saved".
  - `bodyUnavailable`: re-read with the read twin where there is one, else reject and toast "saved".
- `shared/link/read-twins.ts` (new): the table of read twins, starting with `PUT users/{id}` (`saveCurrentUser`, `src/api/user.ts:120-126`) re-read by `GET auth/user`.
- Electron: `transport-electron.ts` passes the request id; `serverConnection.js`'s `vrcx-rpc` sends it (done in P2-06).
- The rejection seen by upstream callers keeps today's shape (`Error` with a message), so no call site changes (invariant 1).

**Tests.**

- `server/test/link/rpc-retry.test.ts` (new), fake transport and timers: the retry schedule; which results retry; window end "not saved" vs "unknown"; one toast per call; `request.status` settles kept ids on reconnect; **reconnect after expiry**: with the clock moved on 25 hours, the kept id is asked about with `heldFor` over 23 hours and an `expired` answer gives the "outcome unknown" toast, not "not saved"; `bodyUnavailable` with and without a twin; `maintenance` has no timeout; `versionMismatch` sends nothing.
- `server/test/link/read-twins.test.ts` (new): every twin is a `GET`.
- **Retry property** ([09](../09-tests.md) §4): for any attempt whose reply is dropped, the scripted server sees the write applied once.
- Harness: **S19** (reply dropped, retry gets the stored reply, row once; allow-listed methods only until 3.6) and **S22** (a), (b) and (c) turn to `test`.

**Docs.**

- README "What this fork adds", Architecture: "changes you make survive a dropped connection: they are retried and applied once, and if the server cannot confirm a change you are told, then told again once it is back whether it was saved".
- `docs/known-limitations.md`: kept request ids live in memory, so a reload before the server is back loses the "saved / not saved" follow-up ([03](../03-guarantees.md) §7).

**Release / rollout.** MINOR. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] S19 and S22 pass.
- [ ] By hand: stop the server for 90 s while changing a setting in the browser; the "may not be saved" toast appears once; after the restart, a "saved" toast.

---

### P2-12 `/api/health`

- **Spec tasks:** 2.8 ([04](../04-sync-channel.md) §9).
- **Depends on:** P2-02, P2-10; phase 1's gateway stats ([07](../07-database-worker.md) §3.5).

**Changes.**

- `server/src/http/health.ts` (new): `collectHealth(deps)` returns:
  - event-loop delay p50, p99 and max from `perf_hooks.monitorEventLoopDelay()` (resolution 10 ms), reset each minute;
  - sync clients: client id, session `jti` prefix, `bufferedAmount`, last pong age; hub's replay range (`seq` first/last), bytes, resumes refused for size;
  - the gateway's queue depth, statements in flight, longest block per kind (from phase 1);
  - signed in to VRChat, age of the last pipeline frame (the tap records it);
  - `devices: []` and `seat: null` until 4.1 fills them and adds the release-seat and forget routes ([04](../04-sync-channel.md) §9);
  - 13's warnings, from the phase-0 functions that compute them (`enablePrimaryPassword` stored on, a stored `VRCX_forkUpdateRepo` not followed);
  - `protocol`, `serverVersion`, and `memory` (`process.memoryUsage()` RSS and heap, which the soak reads; [04](../04-sync-channel.md) §9).
- `server/src/http-server.ts`: `GET /api/health`, session-authenticated (cookie or bearer), 401 otherwise.
- `server/src/cli.ts` `serve`: logs the same figures once a minute at `info`.

**Tests.** `server/test/http/health.test.ts` (new): 401 without a session; fields present and typed; the event-loop figure moves when the loop is blocked for 100 ms; sync client listed after a scripted connect.

**Docs.**

- `server/README.md`: `/api/health` and the once-a-minute log line.
- README "What this fork adds", Server features: "a health page (`/api/health`) shows event-loop delay, connected clients and the database queue".

**Release / rollout.** MINOR. Rollback: redeploy.

**Done when.**

- [ ] Common checklist.
- [ ] `curl -H "Authorization: Bearer <token>" http://localhost:9000/api/health` on a local `serve` returns the fields.

---

### P2-13 Soak workflow

- **Spec tasks:** 2.9 ([09](../09-tests.md) §2.1; [08](../08-structure-and-tooling.md) §5).
- **Depends on:** P2-09, P2-11, P2-12; the harness of 0.11a and 0.11b.

**Changes.**

- `server/test/soak/soak.ts` (new, a script, not a Vitest file, so `test:server` never runs it): starts the fake VRChat and the server under test with the launcher (scratch `VRCX_DATABASE` and `VRCX_DATA_DIR`), two headless clients (one web profile, one desktop profile with the game not running), scripts friend state changes at a steady rate and a client write every few seconds, restarts the server every 5 minutes for 60 minutes. At the end:
  - no duplicate row: per table, groups by every column but the id and counts groups over one (feed, friend log, notifications, game log), and reports each;
  - no client stuck: each client's link is `connected` and its last `seq` equals the hub's within 30 s of the last restart;
  - server memory: RSS from `/api/health` after the first and the last restart, growth under 20 MB.
  - Writes a JSON report and exits non-zero on a failure. `--minutes` and `--restart-every` options for local runs.
- `.github/workflows/soak.yaml` (new): `schedule` (nightly) and `workflow_dispatch`; one job, `timeout-minutes: 90`; uploads the report; on failure opens or updates an issue labelled `soak` with `gh issue create`/`gh issue comment` (permissions `issues: write`, `contents: read`). Pinned actions as in the other workflows; passes actionlint and zizmor (0.10).
- `package.json`: `"soak": "node --import ./server/register-hooks.mts server/test/soak/soak.ts"`.

**Tests.** The script's checks are the test. A 3-minute dry run (`--minutes 3 --restart-every 1`) in the PR proves it runs.

**Docs.** `docs/development.md`: how to run the soak locally and read the report.

**Release / rollout.** No release (tests and CI only).

**Done when.**

- [ ] `pnpm run soak -- --minutes 3 --restart-every 1` passes locally.
- [ ] A `workflow_dispatch` run of `soak.yaml` completes its hour and passes.

---

### P2-14 Playwright against the web bundle (only if D8 says yes)

- **Spec tasks:** 2.10 ([09](../09-tests.md) §8).
- **Depends on:** D8 decided yes; P2-09. The owner's agreement to add `@playwright/test` (AGENTS.md: no new software without permission).

**Changes.**

- `package.json`: `@playwright/test` as a root `devDependency` ([08](../08-structure-and-tooling.md) §7); script `"test:e2e": "playwright test -c e2e/playwright.config.ts"`.
- `e2e/playwright.config.ts` (new): one Chromium project; `webServer` starts the fake VRChat and `serve` through the harness launcher with a built web bundle (`pnpm run build-web`).
- `e2e/*.spec.ts` (new), the five tests of [09](../09-tests.md) §8. In phase 2 four are live: sign in; a friend's change appears in the Feed once; a setting changed in a second tab reaches the first; recovery from a server restart (the browser transport's first test). "A game-log row pushed by the server appears" is `test.fixme` until phase 3 brings `row` messages.
- `.github/workflows/e2e.yaml` (new): on pull requests touching `client-web/**`, `shared/**`, `server/**`, `vrcx`, `patches/**`, `overlay/**`; installs browsers with `npx playwright install --with-deps chromium`; uploads traces on failure.
- `.gitignore`: Playwright's output folders.

**Tests.** The specs.

**Docs.** `docs/development.md`: Playwright is optional locally and downloads a browser.

**Release / rollout.** No release.

**Done when.**

- [ ] `e2e.yaml` green on the PR; each live spec fails when its feature is broken by hand once.

## 2. Order and parallelism

```
P2-00 (SP3) ───────────────┐
P2-01 ─┬─ P2-02 ─ P2-03 ───┴─ P2-04 ─ P2-05 ─ P2-06 ─┐
       │                                              ├─ P2-09 ─┬─ P2-13
       ├─ P2-07 ──────────────────────────────────────┤         └─ P2-14
       ├─ P2-08 ──────────────────────────────────────┘
       └─ P2-10 (needs SP7) ─────────── P2-11 (after P2-06)
P2-02 + P2-10 ─ P2-12
```

- P2-00 runs beside P2-01 to P2-03 and must be recorded before P2-04.
- P2-07, P2-08 and P2-10 need only P2-01 (and phase 1, SP7 for P2-10), so they can be built while the link is.
- P2-11 needs P2-06 (both transports) and P2-10.
- P2-12 needs P2-02 and P2-10.
- P2-13 and P2-14 come last; neither gates a release.

## 3. Phase acceptance

| Acceptance item ([10](../10-delivery-plan.md) §2)                                                   | Delivered by                                                    |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| S11                                                                                                 | P2-02                                                           |
| S12                                                                                                 | P2-09                                                           |
| S19 (allow-listed methods until 3.6)                                                                | P2-10, P2-11                                                    |
| S20 (allow-listed methods until 3.6)                                                                | P2-10                                                           |
| S21                                                                                                 | P2-10                                                           |
| S22                                                                                                 | P2-11                                                           |
| S29                                                                                                 | P2-09                                                           |
| S35                                                                                                 | P2-02 (server), P2-05 (client)                                  |
| SP3's hand-driven check recorded                                                                    | P2-00                                                           |
| Resume property                                                                                     | P2-02 (server), P2-04 (link)                                    |
| Retry property                                                                                      | P2-11                                                           |
| Codec property                                                                                      | P2-01                                                           |
| Router-reload drift test fails closed                                                               | P2-08                                                           |
| Alert-sink scan fails closed                                                                        | P2-07                                                           |
| Soak: one hour, two clients, restart every 5 min; no duplicate, no stuck client, memory under 20 MB | P2-13 (a `workflow_dispatch` run recorded in the acceptance PR) |
| Coverage floors: `shared/protocol` 90%, `server/src/sync` 80%                                       | P2-01, P2-02                                                    |
| Nightly run of the remaining `test.fails` scenarios on the acceptance PR                            | after P2-12 ([09](../09-tests.md) §2.3)                         |

The acceptance PR is the one that merges last before `release/next` is merged; it records the soak run and the nightly integration run.

## 4. Risks and open questions

Decisions to take before a PR starts, all by the owner:

- **D8** (Playwright in CI): before the phase starts. If no, P2-14 is dropped and the browser transport is covered by `server/test/link/*` and the headless client only.
- **SP7 result or fallback** (phase 1): before P2-10.
  The four questions below are open in [10](../10-delivery-plan.md) §8 under these ids, with the spec's recommendation; the plan follows each recommendation.

- **P2-Q1. `notification` derived in phase 2?** Making it derived in task 2.5 would move automatic invite replies and declines to the server a phase early, using the API location instead of a desktop's game-log location ([05](../05-commit-gate.md) §7.2). Recommendation, which the spec now writes in ([05](../05-commit-gate.md) §6, [10](../10-delivery-plan.md) §2 items 2.5 and 3.4): raw until 3.4, with the rest of the automatic requests. P2-03 says what changes if the owner chooses otherwise. Decide before P2-03.
- **P2-Q2. Absent `X-Vrcx-Request`.** The plan treats an absent header as an unrecorded call (the main process's reachability check, `overlay/src-electron/serverConnection.js:216-243`, and scripts), as [04](../04-sync-channel.md) §10 recommends. The alternative, refusing it, needs every caller changed in the same release. Decide before P2-10.
- **P2-Q3. `@tsconfig/strictest`.** The plan writes the flags inline, with the package as the reference list, as [08](../08-structure-and-tooling.md) §4 now says. Installing the package needs the owner's agreement as new software. Decide before P2-01.
- **P2-Q4. Soak "no duplicate row" in phase 2.** Clients still write derived rows in phase 2, guarded only by `feed-dedup`'s window. A full-form resync after each restart reloads the friend log and may write rows. Recommendation: run P2-13 early in dry mode; if the soak reports duplicates that phase 3's gate removes (S2 is phase 3's), name them as known in phase 2's acceptance. Decide before phase 2's acceptance.

Risks:

- **R5** (resync drives upstream as at login): SP3 first (P2-00), the login-loader contract test (P2-09). Fallback recorded in P2-00: reload the page on resync.
- **Vite dev server and `shared/`.** `pnpm run dev-web` serves `client-web/` as root; `shared/` is outside it. Vite allows files under the detected workspace root (the repository, which has `pnpm-workspace.yaml`), so it should load. P2-05's hand check confirms it.
- **The stand-in versus upstream changes to `websocket.js`.** If upstream reads more of the socket than `onopen`, `onclose`, `onerror`, `onmessage`, `readyState` and `close()`, the stand-in misses it. The relay already depends on the same surface (`client-desktop/shims/pipeline-relay.ts:5-11`). Add `src/services/websocket.js` to the AGENTS.md §6.2 list of files to diff (P2-05).
- **Phase-1 hook shape.** P2-10 assumes 1.4 exposes a way to add a statement to a wrapped write's transaction. If it does not, P2-10 adds it to the gateway, and the phase-1 plan should be told.
- **Many MINORs.** If `release/next` is merged mid-phase, each MINOR bumps PROTOCOL and makes every desktop update. Hold it until P2-12.

## 5. Spec discrepancies

Every item this plan reported is fixed in the spec, 9 December 2026; the PRs above follow the corrected text. None is still open. Kept for the record:

1. **Device seat in health before devices exist.** Fixed in the spec, 9 December 2026: 2.8 ships the device section empty and 4.1 fills it with the seat and the release-seat and forget routes ([04](../04-sync-channel.md) §9, [10](../10-delivery-plan.md) §2 items 2.8 and 4.1). P2-12.
2. **`config.version` has no source in phase 2.** Fixed in the spec, 9 December 2026: version 0 means unversioned and is applied unconditionally, in `seq` order, until 3.5 ([04](../04-sync-channel.md) §2, [appendix B](../appendix-b-schemas.md) §1). P2-01, P2-03, P2-09.
3. **Group instances are lost after a resync.** Fixed in the spec, 9 December 2026: the resync fetches them, in both forms, while `isFriendsLoaded` is true ([04](../04-sync-channel.md) §7.4, "Group instances"). P2-09.
4. **Resync while signed out.** Fixed in the spec, 9 December 2026: a client that is not signed in re-reads the settings, delivers held `config` messages, drops the rest and never calls `runInitFriendsListFlow` ([04](../04-sync-channel.md) §7). The plan's earlier "only clears the hold" is replaced by that in P2-09.
5. **`accountReady` can starve a client that signs the server in.** Fixed in the spec, 9 December 2026: a client's successful proxied `auth/user` while the server is signed out starts the server's restore at once ([04](../04-sync-channel.md) §4). Added to P2-02.
6. **`/api/stream` removal timing.** Fixed in the spec, 9 December 2026: removed in 2.4 ([10](../10-delivery-plan.md) §2). P2-06.
7. **Automatic replies in phase 2 or 3.** Fixed in the spec, 9 December 2026: `notification` stays raw in 2.5 and becomes derived in 3.4, as open question P2-Q1 recommends ([05](../05-commit-gate.md) §6; [10](../10-delivery-plan.md) §2, §8). P2-03 now follows it; the plan's earlier recommendation (derived in phase 2) is withdrawn.
8. **`X-Vrcx-Request` absent.** Fixed in the spec, 9 December 2026: recorded as open question P2-Q2 with the plan's recommendation ([04](../04-sync-channel.md) §10, [10](../10-delivery-plan.md) §8). P2-10.
9. **`notStarted` versus today's start-up hold.** Fixed in the spec, 9 December 2026: from 2.7 `/api/rpc` answers `notStarted`, and every other route keeps the hold (`server/src/http-server.ts:548-595`; [04](../04-sync-channel.md) §10). P2-10.
10. **How the hub detects the server's pipeline reconnect.** Fixed in the spec, 9 December 2026: the tap's reopen after a close code other than 1000 or 1001, and `superviseSession`'s re-sign-in ([04](../04-sync-channel.md) §4.3). P2-02.
11. **The version gate's source.** Fixed in the spec, 9 December 2026: the check runs in the Electron main process from `/api/update-info` ([04](../04-sync-channel.md) §5, [10](../10-delivery-plan.md) §2 item 2.4). P2-06.
12. **`@tsconfig/strictest` is a new package.** Fixed in the spec, 9 December 2026: the flags are written inline, with the package as the reference list ([08](../08-structure-and-tooling.md) §4); open question P2-Q3 ([10](../10-delivery-plan.md) §8). P2-01.
13. **The soak's memory figure has no source.** Fixed in the spec, 9 December 2026: health reports `process.memoryUsage()` ([04](../04-sync-channel.md) §9, [10](../10-delivery-plan.md) §2 item 2.8). P2-12.
14. **Codec property and the manifest.** Fixed in the spec, 9 December 2026: in phase 2 the generator covers JSON values with `Map`, `Set` and `undefined` in arrays, and 3.1 narrows it to the manifest ([09](../09-tests.md) §4). P2-01.
