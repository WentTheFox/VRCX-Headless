# Phase 0a: security fixes to today's code

**Scope.** The phase-0 items that change the server's behaviour to close holes in today's code: bound parameters for the database values a client can reach, the table-prefix rule and the RPC type checks of the `db` target, the client-set update repository, RPC access control (allow-lists, server-only keys, one config read path, the saved-password placeholder, the local `/auth` answer, relay filtering; the `Execute` address policy was built and then dropped, decision 0a-R5), the VRChat-host rule for the caches and the Discord-id table, request hardening (Origin and content type, a bearer-only `/api/import` and `/api/session/refresh`, persistent revocations, sockets closed with their session), the web-bundle MINOR match and an explicit `synchronous=FULL`. None of it changes the wire format. Each item stands on its own and does not depend on the database worker or the sync channel. The design is in [13-access-control.md](../13-access-control.md); the task rows are in [10 §2, phase 0](../10-delivery-plan.md).

**Severity: low, as defence in depth** ([13 §1.3](../13-access-control.md), decision D15 in [10 §8](../10-delivery-plan.md)). Every caller of `/api/rpc` is signed in and is the account's owner; the session cookie is `SameSite=Strict` (`server/src/http-server.ts:304`); Vue escapes rendered text and nothing in `vrcx/src` or `overlay/src` uses `v-html`; local mode has no RPC. These holes matter only if something already runs script in a client (a compromised dependency, a hostile bundle). So nothing here is shipped ahead of other phase-0 work: the PRs are ordered by what depends on them ("Order and parallelism" below), not by urgency.

**Spec tasks covered:** 0.1a, 0.1b, 0.1c, 0.2, 0.3, 0.4, 0.6 ([10 §2](../10-delivery-plan.md)). Scenarios S36, S37, S42, S43, S44 ([09 §2](../09-tests.md)). Decisions taken on 9 December 2026: D14 (bound parameters), D15 (severity), 0a-R1 (`getAvatarHistory` covered) and 0a-R2 (which ids `initUserTables` accepts); while this plan was built, the same day, 0a-R4 (as recommended), 0a-R5 (the address policy dropped, which makes 0a-R3 moot) and 0a-R6 to 0a-R10 ([10 §8](../10-delivery-plan.md)). None is open.

**Status (9 December 2026): implemented** on branch `feat/server-access-hardening`, P0S-01 to P0S-11 with P0T-01 (af3cd377) ahead of them. P0S-06 was built and then dropped. Each pull request below has a **Status** line naming its commits and where the code departed from the plan; the plan text under it is kept as written, so references stay stable, and the spec ([13](../13-access-control.md)) describes what was built.

**Prerequisites:** P0T-01, the release planner (0.14), merges first: [10 §2](../10-delivery-plan.md) orders phase 0 "0.14 first, then the rest in the order the phase 0 plans give". Nothing else. The scenario versions of S36, S37, S42, S43 and S44 need the server harness (the 0.11a harness PR in phase-0b) and the client and device harnesses (the 0.11b and 0.11c PRs in phase-0b). Until those land, every case here is a unit or integration test in `server/test` (Vitest, `pnpm run test:server`), or, for the upstream patch, an overlay `*.fork.test.js` (`pnpm test`). When 0.11c adds the scenario files, these five go in as ordinary tests, not expected failures ([09 §1](../09-tests.md)).

**Release kind:** every PR here changes server code, so the release planner (`server/scripts/release-plan.ts`) makes each one a **MINOR** ([docs/release.md](../../../release.md), [10 §1](../10-delivery-plan.md)). The MINORs may be batched, as [10 §2](../10-delivery-plan.md) allows, so that a rollback needs fewer manual desktop downgrades.

**Conventions for every PR.** Fork code is TypeScript with erasable syntax only, and relative fork imports carry `.ts` (AGENTS.md §1). No upstream file is edited unless the PR names a patch; only P0S-01 does. Every type check and refusal lives in `dispatchRpc`'s path, not in `WebApiShim` or `configRepository`: the server's own in-process callers keep full access ([13 §2](../13-access-control.md)). The bound parameters of P0S-01 are the exception, because they sit in upstream's facade and protect every caller.

---

## Pull requests

### P0S-01 `db` target: bound-parameters patch, table-prefix rule, RPC type checks and the scan

- **Status: implemented** in 0b0b0875 (the patch, all five sites), 1293dd5f (table-prefix rule, type checks, scan) and f7f5186a (scan and prefix rule tightened). Departures (decision 0a-R10): `USER_ID_RE` also accepts VRChat's legacy 10-character ids (`^(?:usr_[0-9a-f-]{36}|[0-9A-Za-z]{10})$`); a skipped `initUserTables` is logged, and `fetchJarUserId` gives up after 10 seconds; the scan has no `bound-value` entries keyed on an argument, since such an entry would also cover a later unbound use of it, and instead skips a `const` template whose every read is a bound parameter's value (with a fixture, `bound-search.js`, that proves an unbound use still fails); its header says it sees template literals only.
- **Spec:** 0.1a, all four parts ([13 §1.1, §4.4](../13-access-control.md); [10 §6.1](../10-delivery-plan.md) for the patch; [appendix A §8](../appendix-a-database-methods.md)). Decisions D14, 0a-R1, 0a-R2. Scenario S42.
- **Depends on:** nothing in this plan. The scan of part 4 was a separate PR (P0S-03) in the first draft of this plan; it is folded in here because its rule, "no method argument reaches SQL text except the table prefix", only passes once the patch has bound the value sites, and a patch without the scan would not stop the next sync from adding a new site.

**Changes, part 1: the upstream patch** `patches/security/parameterise-user-queries.patch` (new topic folder `security`). Made as a commit in `vrcx/` on `fork/patched` and written back with `pnpm run vrcx:export` ([patches/README.md](../../../../patches/README.md) "Add a patch"). It changes no signature and no result.

- `src/services/database/avatarFavorites.js`, `getAvatarHistory(currentUserId, limit = 100)` (`:75-94`, the SQL at `:92`): `WHERE author_id != @currentUserId … LIMIT @limit`, with `{ '@currentUserId': currentUserId, '@limit': limit }` as `sqliteService.execute`'s third argument (`vrcx/src/services/sqlite.js:47`). SQLite binds a `LIMIT` value.
- `src/services/database/friendLogCurrent.js`, `setFriendLogCurrentArray(inputData)` (`:32-52`, the values at `:47`): each row becomes `(@u<i>, @d<i>, @t<i>, @n<i>)`, with the three string fields bound as they are when they are strings and `''` otherwise (today's rule, without the `''` doubling), and `friendNumber` bound as it comes. Rows go in statements of 250, as `activityV2.js:345-365` already does for its multi-row insert, so a large friend list stays well under SQLite's host-parameter limit.
- `src/services/database/gameLog.js`, `getAllUserStats(userIds, displayNames)` (`:477-497`): the two `IN` lists are built from `@id<i>` and `@name<i>`, one per element, and the values are bound; the hand-made quoting at `:485` and `:490` goes.
- Two more sites that the scan's rule reaches and the spec does not yet list (discrepancies 16 and 17). Without them the scan fails on the patched facade:
  - `gameLog.js`, `deleteGameLogInstance(input)` (`:1595-1604`): `id in (${input.events.join(',')})` becomes `id IN (@e0, @e1, …)`. Its only caller is the Previous Instances dialog (`vrcx/src/components/dialogs/PreviousInstancesDialog/PreviousInstancesListDialog.vue:165`).
  - `notifications.js`, `lookupNotificationDatabase(search, filters, vipList, maxEntries)` (`:32-69`): `LIMIT ${maxEntries}` at `:68` becomes `LIMIT @maxEntries`. Its `search`, `filters` and `vipList` stay as they are: each is escaped by the method and throws on a non-string (the "escaped" class of part 4).
- The commit message records the intent (AGENTS.md §2, invariant 6): these queries built SQL text from values a caller passes, so a crafted id, number or list entry could read or change other tables; a bound parameter is the only fix inside the method, and no alias or overlay file can reach the SQL text. It is offered upstream as a plain security fix, since upstream's desktop app runs the same queries; if upstream takes it, the patch is dropped at the next sync (AGENTS.md §6.1). Trailers: `Patch-Topic: security`, `Patch-Name: parameterise-user-queries`.
- `patches/README.md` "Topics": add `security/`, "Add a patch here when it closes a security hole in upstream's own code. Offer it upstream, and drop it at the sync after upstream takes it."
- AGENTS.md §6.1, item 3 ("`src/services/database/**` … have no patches"): name `security/parameterise-user-queries` as the one exception, which changes no call site ([10 §6.1](../10-delivery-plan.md)).
- Upstream's `src/services/database/__tests__/gameLog.test.js` does not test these methods, so no upstream test changes.

**Changes, part 2: the table-prefix rule** (`server/src/rpc-db-policy.ts`, `server/src/rpc.ts`). SQLite does not bind identifiers, so the prefix `initUserTables` builds (`vrcx/src/services/database/index.js:61-67`) stays guarded on the RPC side (decision 0a-R2).

- `rpc-db-policy.ts`: add `USER_ID_RE = /^usr_[0-9a-f-]{36}$/`, and `export async function resolveInitUserTables(userId: unknown, context: { getCurrentUserId: () => string | null | undefined; fetchJarUserId: () => Promise<string | null> }): Promise<'run' | 'skip'>`:
  - `'skip'` unless `userId` is a string matching `USER_ID_RE`;
  - `'run'` if it equals `getCurrentUserId()`;
  - otherwise one `fetchJarUserId()`, and `'run'` only if that returns `userId`. This covers a client that logged in before the server's stores signed in, and a client that has just switched the server's jar to another saved account while `currentUser.id` still names the old one ([13 §4.4](../13-access-control.md)).
- `rpc.ts`:
  - Extend `dispatchRpc`'s `options` type with `getCurrentUser?: () => any`. `createHttpServer` already passes the whole `options` (`http-server.ts:1020`), which includes `getCurrentUser` from `cli.ts:721`, so nothing new needs wiring.
  - For `initUserTables`, call `resolveInitUserTables`; on `'skip'` return `{ ok: true, result: null }` without calling the facade, so a client's ordinary call after login (`vrcx/src/stores/auth.js:870`) never fails.
  - `fetchJarUserId` calls the server's own ``globalThis.WebApi.Execute({ url: `${AppDebug.endpointDomain}/auth/user`, method: 'GET' })``, parses `Item2` and returns `json.id` when `Item1 === 200`. That is the server's jar, in process, with no RPC policy. `AppDebug` comes from `vrcx/src/services/appConfig.js`, as `cli.ts:50` imports it.

**Changes, part 3: the RPC type checks**, a second layer: they give a clear error and still hold after a sync that drops the patch ([13 §4.4](../13-access-control.md)).

- `rpc-db-policy.ts`: add `DB_ARGUMENT_CHECKS: Record<string, (args: unknown[]) => string | null>`, beside `SIZE_ARGUMENTS` (`:43`), each returning a refusal message or null, and export `checkDbArguments(method, args)`. Entries:
  - `getAllUserStats`: both arguments arrays; every id a string matching `USER_ID_RE`; every display name a string.
  - `setFriendLogCurrentArray`: an array, and every entry's `friendNumber` satisfies `Number.isInteger`. The only caller, `initFriendLog` (`vrcx/src/stores/friend.js:892`), passes 0. From task 3.1 the method is `event` and a client cannot call it ([appendix A §1](../appendix-a-database-methods.md)).
  - `getAvatarHistory`: `currentUserId` matches `USER_ID_RE`. Its `limit` gets a `SIZE_ARGUMENTS` entry, `{ index: 1, min: 1, max: TABLE_MAX_SIZE_MAX }`: a number is clamped, anything else becomes `undefined`, so the method's default of 100 applies ([13 §4.4](../13-access-control.md), [appendix A §8](../appendix-a-database-methods.md); see discrepancy 18 on [09](../09-tests.md) S42's "refused").
  - `deleteGameLogInstance`: `input.events` an array of integers (discrepancy 16).
- `rpc.ts`, the `target === 'db'` branch (`:131-139`): after `refuseDbMethod`, call `checkDbArguments` on the decoded arguments and return `{ ok: false, error }` on refusal.
- Update `rpc.ts`'s and `rpc-db-policy.ts`'s header comments: the `db` target checks arguments as well as method names, the checks move into each method's manifest entry in task 3.1, and the value sites themselves are bound by the patch.

**Changes, part 4: the contract scan** (fail closed, [13 §4.4](../13-access-control.md)).

- `server/test/helpers/db-interpolation-scan.ts` (new): parses every `vrcx/src/services/database/*.js` file (not `__tests__`) with the `typescript` compiler API (`ts.createSourceFile(..., ScriptKind.JS)`); `typescript` is already hoisted to the root `node_modules` from `vrcx/package.json:109`. It:
  - finds every method of the exported object literal and every top-level function;
  - finds every `TemplateExpression` in their bodies and skips those that cannot reach SQL text: the value of a property whose name starts with `@` (a bound value, such as `` '@instanceLike': `%${instanceId}%` ``, `gameLog.js:655`), an element-access key (``args[`@userId_${suffix}`]``, `activityV2.js:350-356`) and an argument to `console.*`;
  - classes each remaining `${…}` span by its expression: a literal; `dbVars.*` (the table prefix, `dbVars.userId` and the size settings, which only the prefix rule and the clamps set); otherwise it needs an entry in the reviewed table.
- `server/test/db-interpolation-contract.test.ts` (new) holds the reviewed table `DB_SQL_INTERPOLATIONS`, keyed `file:method:expression`, with one of the spec's classes:
  - `constant`: a local fragment the method builds only from literals and bound parameters' names (for example `op` at `gameLog.js:1422`, `checkString` at `:636`, `vipQuery` built from placeholders), or from no argument at all (`dateOffset` from `new Date()`, `gameLog.js:8-23`);
  - `parameter-name`: a template that only builds the name of a `@parameter` or a list of them (`activityV2.js:350-362`, `feed.js:16-19`, and the lists the patch adds);
  - `escaped`: existing upstream code that quotes a value and doubles every `'` (`notifications.js:33-45`, `friendLogHistory.js:66,90`, `gameLog.js:737`, `mutualGraph.js:61-178`). Each entry names the argument and the line where the method throws on, or skips, a non-string; the class is allowed only for such arguments.
- It fails, naming file and line, on: a span in no class; a table entry that matched nothing (stale after a sync); fewer than one method per file, or fewer than 100 spans in total (today `grep '\${'` counts about 240, most of them `dbVars`).
- `server/test/fixtures/db-interpolation/uncovered.js` (new): a facade-shaped module with one method that interpolates an argument. The test runs the scanner on it and expects exactly one failure.
- Phase-0b's P0T-19 moves this scanner onto its shared `scan.ts` with no change of rule, if it merges later; if it merges first, this PR builds on it.

**Tests**

- `overlay/src/services/database/__tests__/parameteriseUserQueries.fork.test.js` (new; beside upstream's `gameLog.test.js` once applied, AGENTS.md §2 invariant 7), with `../../sqlite.js` mocked as `gameLog.test.js` does: for each of the five methods, the SQL text passed to `execute`/`executeNonQuery` contains none of the argument values, and the argument map binds each one; `setFriendLogCurrentArray` with 600 rows makes three statements; a display name `O'Brien` is bound as it is.
- `server/test/rpc.test.ts`, new `describe('db arguments')`, with a fake handle that records calls:
  - `initUserTables` with `'configs /*'`, `'cookies /*'`, a malformed id and another account's id (the fake jar returns the signed-in id): answers `{ ok: true, result: null }` and never reaches the facade;
  - `initUserTables` with the signed-in id: reaches the facade;
  - server not signed in (`getCurrentUser` returns undefined): the id the fake jar returns runs, and any other id is skipped;
  - jar switched (`getCurrentUser` is A, the jar returns B): B runs;
  - `getAllUserStats(["x') UNION SELECT key,value,0,0,'',0 FROM configs /*"], [])`, a string as `userIds` and a non-string display name: each refused;
  - `setFriendLogCurrentArray` with `friendNumber` of `'0); DROP TABLE x; --'`, `1.5`, `NaN` and missing: each refused; with 0: passes;
  - `getAvatarHistory` with `"x' OR 1=1 --"`: refused; limit `'1; --'` becomes undefined, and 10 000 000 is clamped;
  - `deleteGameLogInstance` with `events: ['1) OR (1=1']`: refused.
- `server/test/rpc-db-injection.test.ts` (new): the real facade, `openDatabase` on a temporary file as `http-server.test.ts:22` does. After `initUserTables(<signed-in id>)` it writes a friend-log row and a `configs` row. Then:
  - over `dispatchRpc`, `initUserTables('configs /*')` followed by `getFriendLogCurrent()`: the reply holds the friend-log row and no `configs` row, and `handle.dbVars.userPrefix` and `dbVars.userId` are unchanged;
  - called directly on the patched facade, past the RPC checks, the S42 payloads against `getAllUserStats`, `setFriendLogCurrentArray`, `getAvatarHistory` and `deleteGameLogInstance` return no `configs` or `cookies` row and change no other table: the bound parameters hold on their own ([13 §6](../13-access-control.md)).
  - This is S42 as an integration test. The scenario version arrives with the 0.11a and 0.11c harness PRs in phase-0b.
- `server/test/db-interpolation-contract.test.ts`: passes on the patched facade; fails on the fixture and on a stale table entry.

**Docs**

- The patch message, `patches/README.md` "Topics" and AGENTS.md §6.1 item 3, as above.
- AGENTS.md §6.2 checklist: one line, "A new `${…}` in `src/services/database/` that reaches SQL text fails `db-interpolation-contract.test.ts`: bind it in `patches/security/parameterise-user-queries.patch`, or, for a value the method escapes itself and no client can pass unchecked, add a reviewed entry." When upstream takes the patch, the sync drops it and the RPC type checks stay.
- `server/README.md` "Security notes": one line, "database values a client can reach are bound parameters; the table prefix comes only from a user id the server confirms". The `/api/rpc` bullet is rewritten in P0S-04.
- README "What this fork adds": none (a fix).

**Release / rollout**

- MINOR. No operator steps.
- The patch is in the facade the desktop's local mode runs too (upstream's app with its own database, AGENTS.md §1), so it is checked there by hand (below).
- Rollback: redeploy the previous image; nothing is stored.

**Done when**

- [ ] `pnpm run vrcx:apply`, then `pnpm run vrcx:check` passes (the new patch applies and `patches/` is what `export` writes)
- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`, `node scripts/check-upstream-format.mts` (the patch's lines), `pnpm run test:server`, `pnpm test` pass
- [ ] `node scripts/coverage.mts --base=main` passes (70% of the added fork lines)
- [ ] Reverting the `@currentUserId` binding makes the scan fail, naming `avatarFavorites.js:92`
- [ ] By hand against a scratch database: `pnpm run server -- serve`, then a signed-in browser console calling `fetch('/api/rpc', …)` with `initUserTables('configs /*')` returns ok, and `getFriendLogCurrent` returns no `configs` row
- [ ] By hand in the desktop client's local mode: the Friend Log fills after login, the avatar history list loads, a Previous Instances row deletes, and the Notifications search returns rows

---

### P0S-02 Update repository fixed by the operator

- **Status: implemented** in cc7d73cb, then 0ca17a91, 937ba874, c1dfaf77 and 444be1b3 for Settings. Departures (decision 0a-R9): the plan's error toast alone left Check Now broken on a default server, which always wrote the field first and was refused. The desktop client now asks for the update information when the store loads (and again before a write if that failed), shows the server's repository while locked, never writes while locked, and writes only a repository that differs from the one in effect. Settings' watcher refreshes the field when the lock arrives; that line is in `patches/updater/fork-update-settings.patch` (fork-added lines), replacing a store-side trick of 937ba874 that could race. The test mounts the real System tab (`SystemTab.fork.test.js`) instead of a hand-copied watcher.
- **Spec:** 0.1b, [13 §4.6](../13-access-control.md). Scenario S44.
- **Depends on:** nothing. P0S-04 builds on it.

**Changes**

- `server/src/update-release.ts`
  - Add `export function isClientUpdateRepoAllowed(): boolean` (`process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO === '1'`).
  - Rewrite `resolveRepo()` (`:87-105`):
    - `VRCX_UPDATE_REPO` gives `{ repo, locked: true }`, as today;
    - otherwise, if `isClientUpdateRepoAllowed()`, the stored `REPO_CONFIG_KEY` value or the default gives `{ locked: false }`, as today;
    - otherwise `{ repo: DEFAULT_FORK_REPO, locked: true }`, and the stored value is not read.
  - Update the doc comments of `REPO_CONFIG_KEY` and `resolveRepo`.
  - Add `export async function warnIgnoredUpdateRepo(configRepository)`: if a value is stored and `isClientUpdateRepoAllowed()` is false, it logs once at `warn`, naming the value and saying how to adopt it (`VRCX_UPDATE_REPO`) or restore the old behaviour (`VRCX_ALLOW_CLIENT_UPDATE_REPO=1`).
- `server/src/rpc.ts`: in the `config` branch, refuse `set*` and `remove` when `String(args[0]).toLowerCase() === 'vrcx_forkupdaterepo'` and `!isClientUpdateRepoAllowed()`, with `Config key is read-only: VRCX_forkUpdateRepo (set VRCX_UPDATE_REPO on the server)`. This is the smallest form of the config-key rule; P0S-04 moves it into `rpc-access.ts`. A refused write returns `ok: false`, so `http-server.ts:1022` relays nothing.
- `server/src/cli.ts` `serve`: call `warnIgnoredUpdateRepo(handle.configRepository)` after `openDatabase` (`:744`), beside `assertUpdateRepoEnv()` (`:730`).
- `server/src/web-bundle.ts`: no code change. `checkForWebBundleUpdateInner` (`:549`) takes its repository from `getUpdateInfo`, so it follows `resolveRepo`. A test pins this.
- `client-web/shims/config.ts` and `client-desktop/shims/config.ts`, `#set`: if `rpcCall` rejects, delete the key from `#written` and rethrow. Without this, a refused write leaves the refused value cached in the client.
- `overlay/src/stores/vrcxUpdaterFork.js`, `setForkUpdateRepo` (`:96-108`): wrap `configRepository.setString` in try/catch. On failure, restore `forkUpdateRepoUrl` to its previous value, show `toast.error(t('message.vrcx_updater.fork_repo_refused', { message }))` and return false. This is an overlay file, so no patch is needed.
- `overlay/src/localization/fork/en.json`: add `message.vrcx_updater.fork_repo_refused` beside `fork_repo_invalid` (`:205`).

**Tests**

- `server/test/update-release.test.ts`:
  - with a stored `VRCX_forkUpdateRepo` and no env: `getUpdateInfo()` names the default repository with `repoLocked: true`, and GitHub is asked only for the default;
  - with `VRCX_UPDATE_REPO`: that repository;
  - with `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`: the stored value, `repoLocked: false`;
  - `warnIgnoredUpdateRepo` logs once when a value is stored and nothing allows it.
- `server/test/web-bundle.test.ts`: with a stored repository and no env, `checkForWebBundleUpdate` downloads nothing from it (mocked `fetch` asserts the URL's repository).
- `server/test/rpc.test.ts`:
  - a client `setString('VRCX_forkUpdateRepo', 'attacker/repo')`, in mixed case too, is refused, and so is `remove`;
  - with `VRCX_ALLOW_CLIENT_UPDATE_REPO=1` the write goes through;
  - a read still works.
- `server/test/http-server.test.ts`: a refused write sends no `/api/stream` frame. This is S44 as an integration test.
- `server/test/client-config-shim.test.ts` (new; Vitest only collects `server/**/*.test.ts`, `server/vitest.config.ts:24`): for both shims, a rejected `setString` rethrows and a later `getString` asks the server again.
- `overlay/src/stores/__tests__/vrcxUpdater.fork.test.js`: a refused `setString` shows the error toast and restores the URL.

**Docs**

- `server/README.md` "Environment":
  - `VRCX_UPDATE_REPO`: now the only way to choose a repository;
  - new `VRCX_ALLOW_CLIENT_UPDATE_REPO`.
- `server/README.md` "Security notes": replace the "a custom update repo needs https or loopback" sentence with "the update repository is the operator's (`VRCX_UPDATE_REPO`)".
- README "What this fork adds" → "Server features", the "Fork update checker" bullet: the repository is set by the server operator.
- `docs/known-limitations.md:29`: a custom repository now comes only from the operator.
- The release PR body (`release/next`, [docs/release.md](../../../release.md) "Cutting a release"): a "Behaviour change" line telling users with a custom repository in Settings to set `VRCX_UPDATE_REPO`.

**Release / rollout**

- MINOR.
- Operators who used a custom repository set `VRCX_UPDATE_REPO`, or set `VRCX_ALLOW_CLIENT_UPDATE_REPO=1` to keep today's behaviour. The stored value is left in place.
- Rollback: redeploy the previous image. The stored value then drives updates again, as before.

**Done when**

- [ ] `pnpm run typecheck`, `lint`, `format:check`, `test:server`, `pnpm test` (the overlay test) pass
- [ ] `node scripts/check-upstream-format.mts` passes (overlay JS is held to upstream's rules)
- [ ] coverage delta passes
- [ ] By hand: with a stored repository, `curl /api/update-info` names `WentTheFox/VRCX-Headless` with `repoLocked: true`, and Settings → Fork Update shows the field locked

---

### P0S-03 (folded into P0S-01)

The database-interpolation scan was a PR of its own in the first draft of this plan. Since the spec's rule became "no method argument reaches SQL text except the table prefix" (D14, 9 December 2026), the scan only passes once the patch has bound the value sites, so it ships with them as part 4 of P0S-01. The id is kept so that references stay stable.

---

### P0S-04 RPC access: method allow-lists, server-only and read-only keys, one read function, the local `/auth` answer

- **Status: implemented** in facb2fd8 and 71c77df5. Decision 0a-R4 was taken as recommended. Departure: the local `/auth` answer checked only the first URL and compared the path as written, so 71c77df5 checks every hop of a client's `Execute`, refuses (rather than follows) a hop or a non-`GET` that reaches the route, and compares paths after decoding, resolving dot segments, folding case and dropping repeated and trailing slashes ([13 §4.1](../13-access-control.md)).
- **Spec:** 0.1c, first part ([13 §4.1](../13-access-control.md) methods and `/auth`, §4.2 keys, §4.3, §4.4 other targets). Scenario S36, apart from `savedCredentials`.
- **Depends on:** P0S-02 (absorbs its key check). Decision 0a-R4, taken as recommended on 9 December 2026 ([13 §4.2](../13-access-control.md)).

**Changes**

- `server/src/rpc-access.ts` (new):
  - **Method lists, as plain data:**
    - `WEBAPI_METHODS = ['Execute']`;
    - `CONFIG_METHODS` (`init`, `remove`, `get`/`set` × `String`/`Bool`/`Int`/`Float`/`Object`/`Array`);
    - `UPDATE_METHODS = ['getUpdateInfo']`, `USERCACHE_METHODS = ['get']`, `ENTITYCACHE_METHODS = ['get', 'getFresh']`, `APIKEYS_METHODS = ['list', 'create', 'revoke']`.
    - The `db` target keeps `rpc-db-policy.ts`'s rule (manifest in 3.1).
    - Export `isMethodAllowed(target, method)`.
  - **Keys:**
    - `normalizeConfigKey(key) = String(key).toLowerCase()`.
    - `SERVER_ONLY_CONFIG_KEYS`: the five keys of [13 §4.2](../13-access-control.md), and `isServerOnlyKey(key)`.
    - `READ_ONLY_CONFIG_KEYS`: `VRCX_databaseVersion`, `enablePrimaryPassword`, and `VRCX_forkUpdateRepo` unless `isClientUpdateRepoAllowed()`.
  - **Reads:** `readConfigForClient(configRepository, method, key, defaultValue)`, the one read function:
    - a server-only key returns `defaultValue`;
    - `enablePrimaryPassword` returns `false`;
    - `savedCredentials` passes through `redactSavedCredentials`, a no-op hook until P0S-05;
    - anything else calls the getter.
  - **Writes:** `checkConfigWrite(method, key): 'refuse' | 'ignore' | 'allow'`, with the refusal message beside it:
    - a server-only key, and `VRCX_forkUpdateRepo` while it is read-only: `'refuse'`, an error reply (the overlay awaits the update-repository write and shows the refusal, [13 §4.6](../13-access-control.md));
    - `VRCX_databaseVersion` and `enablePrimaryPassword`: `'ignore'`, which replies ok, stores nothing and logs once per key at `warn`. Upstream writes `enablePrimaryPassword` without awaiting it (`vrcx/src/stores/settings/advanced.js:230`), so an error would surface as an unhandled rejection (0a-R4's recommendation). If the owner decides on an error instead, both keys move to `'refuse'` and nothing else in this PR changes.
- `server/src/db-import.ts:38`: `SERVER_OWNED_CONFIG_KEYS` re-exports the first three from `rpc-access.ts`, so there is one list, and keeps its name for its callers.
- `server/src/rpc.ts`:
  - Replace the `method in Object.prototype || typeof fn !== 'function'` gate (`:111-116`) with `isMethodAllowed` and then the function check. The error text is still `Unknown RPC method: target.method`.
  - In the `config` branch, reads go through `readConfigForClient` and writes through `checkConfigWrite`; an `'ignore'` answers `{ ok: true, result: undefined }` without calling the setter. Remove P0S-02's inline check.
  - In the `webapi` branch, `answerLocally(options)`: a `GET` whose URL is `${AppDebug.endpointDomain}/auth` (the server's endpoint), or whose pathname is `/api/1/auth`, returns `{ Item1: 200, Item2: '{"ok":true,"token":"headless"}' }` without calling `Execute` ([13 §4.1](../13-access-control.md)).
  - Rewrite the header comment: the stale "`GetCookies`/etc. are proxied" (`:24`) goes, and the allow-lists and `rpc-access.ts` are described.
- `server/src/config-sync.ts` `configChangeFrame`:
  - returns `null` for a server-only key (normalised), and for a write `checkConfigWrite` answers `'ignore'`, so no frame relays a value that was not stored;
  - for `savedCredentials`, sends the frame without `value`;
  - fix the header's "device-local allowlist" sentence (`:9-10`).
- `server/src/http-server.ts`: no change. `onConfigWrite` runs only on `result.ok` (`:1021-1022`), and `configChangeFrame` drops the ignored writes (above).
- `client-web/shims/config.ts` and `client-desktop/shims/config.ts`: add `UNCACHED_KEYS = new Set(['vrcx_databaseversion', 'enableprimarypassword'])`, compared lowercased. `#get` and `#set` never cache these keys in `#written` or `#variants` (`client-web/shims/config.ts:37-38`, desktop twin), so after an ignored write the next read returns the server's value ([13 §4.2](../13-access-control.md)). P0S-05 adds `savedcredentials`.

**Tests**

- `server/test/rpc.test.ts`:
  - `webapi.GetCookies`, `SetCookies`, `ClearCookies`, `ExecuteJson` and `constructor` each give `Unknown RPC method`;
  - every server-only key, in mixed case: `get*` returns the default, and `set*`/`remove` are refused;
  - the read-only keys are readable; a write to `VRCX_databaseVersion` or `enablePrimaryPassword` replies ok and leaves the stored value as it was; a write to `VRCX_forkUpdateRepo` is refused;
  - `enablePrimaryPassword` reads `false` with `true` stored;
  - `/auth` is answered locally (the fake `WebApi.Execute` is never called);
  - methods outside each list are refused.
- `server/test/config-sync.test.ts`: a server-only key gives no frame; `savedCredentials` gives a frame with no `value`.
- `server/test/client-config-shim.test.ts` (from P0S-02): for both shims, a read of `enablePrimaryPassword` after a write asks the server again.
- `server/test/rpc-access.test.ts` (new): `readConfigForClient` and `checkConfigWrite` tables. It also asserts that every config key `server/src` writes with a literal or a named constant (`configRepository.set*(`, scanned with the TypeScript parser) is either in `SERVER_ONLY_CONFIG_KEYS` or in a reviewed `SHARED_SERVER_WRITTEN_KEYS` list (`lastUserLoggedIn`, `VRCX_databaseVersion`).
- `server/test/rpc-client-calls.test.ts` (new), the shim contract test of [13 §6](../13-access-control.md):
  - it parses `client-web/shims/*.ts`, `client-desktop/shims/*.ts`, `overlay/src/**/*.{js,vue}` and `server/src/api-keys-page.ts` for `rpcCall('<t>', '<m>'` and `agent.rpc('<t>', ...)` calls;
  - for the config shims, it takes the method names from `ClientConfigRepository`'s prototype;
  - it checks every pair against `isMethodAllowed`.
  - It fails closed if fewer than six targets are found.
- `server/test/rpc-legitimate-calls.test.ts` (new), S36's "no regressions": a real `openDatabase` on a temporary file and `dispatchRpc` with a stub `WebApi`. One case per row of [13 §3](../13-access-control.md):
  - a `db` read and write;
  - every `config` method on an ordinary key, `lastUserLoggedIn` read, write and remove;
  - `webapi.Execute`, `update.getUpdateInfo` (mocked), `usercache.get`, `entitycache.get`/`getFresh`, `apikeys.list`/`create`/`revoke` with `apiEnabled`.
- The existing `http-server.test.ts` cases on `lastUserLoggedIn` (`:245`, `:370`, `:397`), `api-keys.test.ts` and `rpc-seam-contract.test.ts` pass unchanged.

**Docs**

- `server/README.md` "Security notes": replace "`/api/rpc` exposes the full `database`/`configRepository` surface" with a short description of the allow-lists and the server-only keys.
- AGENTS.md §4 "VRChat HTTP" row: "proxied via the server's `webapi` target, `Execute` only".
- AGENTS.md §1 "Who owns what", Settings row: drop "small device-local allowlist", which does not exist (13 §7).
- README "What this fork adds": none.

**Release / rollout:** MINOR. No operator steps. Rollback by redeploying.

**Done when**

- [ ] typecheck, lint, format:check, test:server, pnpm test, coverage delta pass
- [ ] By hand with a real browser client and the desktop client: sign in, open Settings, change a setting in one window and see it in another, open the API key dialog, run an update check, open a user and a world. No `Unknown RPC method` appears in either console.

---

### P0S-05 Saved credentials: redaction, placeholder login, merge on write

- **Status: implemented** in 26a078d4, revised by 54a37ab5, and settled by 7c95a588 (decision 0a-R6). Departures: the placeholder stands for every stored password, the primary password on or off, since an empty one sent upstream's `relogin` down the cookie path, whose 401 deleted the saved login and its ciphertext; with the primary password on, substitution answers "No saved password for this account on the server". The merge keeps a stored password only while the entry's username and endpoint origin are unchanged, and prefers an id-keyed entry over a legacy name-keyed one. A typed-password login and a saved-account click to another account go without the jar's `auth` cookie, which makes account switching work, and a client's `Cookie` header is dropped (`findStoredPassword` became `findStoredLogin`, returning the entry's user id for that check). Stricter designs were built in between and removed by 7c95a588: pinning a login's websocket (54a37ab5), allowing an endpoint, websocket or account change only with a freshly typed password (efd9b99d), and checking that password against a login the client had just made (94d7a6fe, d856d0e2, with `VRCX_ALLOW_CLIENT_CUSTOM_ENDPOINT`). Each turned up a new hole, and every client is the owner, so a signed-in client may now change which account or endpoint the saved logins use. The headless primary-password test (`primaryPasswordHeadless.fork.test.js`) and upstream auth-store flows (`auth.fork.test.js`) stay.
- **Spec:** 0.1c, second part ([13 §4.1](../13-access-control.md) placeholder, §4.2 `savedCredentials`, `enablePrimaryPassword`). Scenario S43, and S36's `savedCredentials` part.
- **Depends on:** P0S-04.

**Changes**

- `server/src/saved-credentials.ts` (new):
  - `PASSWORD_PLACEHOLDER = '__vrcx_headless_saved__'`.
  - `redactSavedCredentials(raw: string): string`. Each entry keeps `user`, and `loginParams.{username, endpoint, websocket}` read from `loginParams`, or else from legacy `loginParmas`. `loginParams.password` is the placeholder when the stored password is non-empty and `enablePrimaryPassword` is off; otherwise `''`. Nothing else is copied. Invalid JSON returns `'{}'`.
  - `mergeSavedCredentials(storedRaw, incomingRaw): string`, matching entries by `user.id`:
    - a placeholder or empty password keeps the stored one;
    - a real password replaces it;
    - incoming `cookies` are ignored, and the stored `cookies` kept;
    - stored entries absent from the incoming value are deleted;
    - output in upstream's shape (`loginParams`), keyed as the incoming object keys them (`migrateStoredUsers` re-keys, `vrcx/src/stores/auth.js:419-428`).
  - `findStoredPassword(storedRaw, username, requestOrigin): string | null`, with an empty endpoint meaning `https://api.vrchat.cloud`.
- `server/src/rpc-access.ts`:
  - wire `redactSavedCredentials` into `readConfigForClient` for every getter of `savedCredentials`;
  - `checkConfigWrite` lets `savedCredentials` through, and `dispatchRpc` writes `mergeSavedCredentials(stored, incoming)` instead of the incoming value, for `setString` only. Any other setter or `remove` on `savedCredentials` is refused; upstream uses only `setString`, `auth.js:158,408,428,569`.
  - Export `buildExecutePolicy()`, which returns `{ substitutePassword: (username, origin) => findStoredPassword(...) }`. The address part follows in P0S-06.
- `server/src/rpc.ts`: the `webapi` branch calls `Execute(options, buildExecutePolicy())`. The in-process `webapi.js` calls stay `Execute(options)`.
- `server/src/shims/webapi.ts`:
  - `Execute(options, rpcPolicy?)` passes the policy into `#send`.
  - In `#send`, before the first hop: if `rpcPolicy`, the `Authorization` header is `Basic`, and its decoded password (`decodeURIComponent` of the part after the first `:`, matching `auth.js:787`) equals the placeholder:
    - look up the stored password for that username and the URL's origin;
    - with none, return `{ Item1: -1, Item2: 'No saved password for this account on the server' }` without sending;
    - with one, rebuild the header with `btoa(encodeURIComponent(u) + ':' + encodeURIComponent(p))`.
  - On each hop, drop `Authorization` when the hop's origin differs from the first hop's origin. Only the substituted header is dropped; any other header follows today's behaviour.
  - Never log the rebuilt header. `log.debug` at `:206` logs only the URL; keep it that way.
- `server/src/cli.ts` `serve`: after `openDatabase`, if `enablePrimaryPassword` is stored as true, `log.warn` once (the [13 §4.2](../13-access-control.md) start-up notice). From task 2.8, which adds `/api/health`, health shows it too; that is phase 2's work.
- `client-web/shims/config.ts`, `client-desktop/shims/config.ts`:
  - `#get` and `#set` never cache `savedCredentials`: P0S-04's `UNCACHED_KEYS` gains `'savedcredentials'`;
  - `applyRemote` already drops a value-less frame (`:46-53`).

**Tests**

- `server/test/saved-credentials.test.ts` (new):
  - the redaction allow-list, including that `cookies` and unknown fields are removed;
  - a `loginParmas` entry is returned as `loginParams` without its password;
  - the placeholder appears only where a usable password is stored;
  - merge: placeholder keeps, empty keeps, real replaces, cookies kept, missing deleted;
  - `migrateStoredUsers`: upstream's own re-keying loop, copied from `auth.js:419-428`, run on the redacted copy of name-keyed legacy entries, then merged, keeps every password under the user-id keys.
- `server/test/webapi-shim.test.ts`, with a local `http.createServer` as the fake VRChat:
  - a placeholder Basic header to the entry's origin arrives with the stored password;
  - to another origin it is refused with the "No saved password" text;
  - after a redirect off the origin, the second hop carries no `Authorization`;
  - the error text contains neither "Invalid Username/Email or Password" nor status 401, so `relogin` (`auth.js:545-551`) keeps the saved login;
  - a typed (non-placeholder) Basic header is sent unchanged;
  - an in-process `Execute` without a policy is unchanged.
- `server/test/http-server.test.ts`:
  - a `savedCredentials` `getString` over `/api/rpc` holds only the placeholder;
  - a write relays a frame with no `value`;
  - after a client write with the placeholder, the stored row still holds the password;
  - no response body or frame in the test contains the stored password (a string search of everything captured).
- `server/test/client-config-shim.test.ts`: both shims send every `savedCredentials` read to the server.
- S43's client flows (`relogin`, the auto-login on a 401, `resendEmail2fa`, `clearCookiesTryLogin`) need the headless client harness; they arrive as scenarios with the 0.11b and 0.11c PRs in phase-0b. Until then the shim-level tests above cover each request those flows send.

**Docs**

- `server/README.md` "Security notes": the stored VRChat password never leaves the server; clients see a placeholder. Note that clicking another saved account signs the server in as that account for every client ([13 §5](../13-access-control.md)).
- AGENTS.md §7 "Credentials are stored as upstream stores them": add "and never sent to a client (`server/src/saved-credentials.ts`)".
- README "What this fork adds" → "Architecture" or "Server features": one bullet, "Saved VRChat passwords stay on the server; clients log in with a placeholder the server completes."

**Release / rollout**

- MINOR. No operator steps.
- A user with primary password on sees it as off. The stored ciphertext is untouched, and the start-up log says so.
- Rollback: redeploy. Stored data is in upstream's shape throughout.

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass
- [ ] By hand on a scratch copy of a real database (deleted afterwards, AGENTS.md §6.3): the Login page lists saved accounts; clicking one signs in; in DevTools, no RPC reply contains the password

---

### P0S-06 `Execute` address policy, checked at connect time

- **Status: dropped** (decision 0a-R5). Built in cab1220b, extended in 44914909 (Alibaba and GCP IPv6 metadata, NAT64 and 6to4) and c86f2704 (NAT64 read in its /96 form only), then removed in 131e41d3: `server/src/address-policy.ts`, the undici dispatcher and proxy pre-check, `undici` in `server/package.json`, and `VRCX_RPC_BLOCK_PRIVATE` and `VRCX_RPC_ALLOWED_PRIVATE_HOSTS`. It was likely to cause problems with proxies and unusual networks for little benefit, since every caller is the signed-in owner, and 0a-R3 is moot. What stays, in `buildExecutePolicy` (`server/src/rpc-access.ts`): `http:` and `https:` only, checked on every hop; the token route refused on every hop (P0S-04); the substituted `Authorization` dropped off-origin (P0S-05). Client requests use the global `fetch`. Nothing below is in the code.
- **Spec:** 0.1c, third part ([13 §4.1](../13-access-control.md) URL policy, §7 undici). Part of S36.
- **Depends on:** P0S-05 (extends the policy object `Execute` takes). Decision 0a-R3, moot since 0a-R5.

**Changes**

- `server/package.json`: add `"undici"` to `dependencies`, at the major already in the lockfile through upstream's tree (8.x; `node_modules/undici` is 8.12.3). Run `pnpm install` and commit `pnpm-lock.yaml`. `node server/scripts/check-deps.ts` reports it as server-only, which is allowed (`check-deps.ts:54-56`). No `vrcx/package.json` patch is needed, because the client does not load it.
- `server/src/address-policy.ts` (new):
  - `classifyAddress(ip)`, which normalises IPv4-mapped IPv6 first and returns `metadata`, `link-local`, `loopback`, `private`, `unique-local` or `public`.
  - `createAddressPolicy({ blockPrivate, allowedPrivateHosts, ownPorts })` from `VRCX_RPC_BLOCK_PRIVATE`, `VRCX_RPC_ALLOWED_PRIVATE_HOSTS`, `VRCX_SERVER_PORT` (default 9000) and `VRCX_PUBLIC_API_PORT`. It returns `check(host, address, port): string | null`.
  - `createPolicyDispatcher(policy)`: an `undici.Agent` whose `connect.lookup` calls `dns.lookup(host, { all: true })`, refuses the connection with a named error if any returned address is refused, and otherwise passes the addresses on. It keeps `autoSelectFamily: true` and `autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS` (`server/src/globals.ts:177`), so the 2.5 s rule of AGENTS.md §3.7 holds. A host that is an IP literal is checked directly.
- `server/src/rpc-access.ts`: `buildExecutePolicy()` gains `dispatcher` (built once per process) and `checkUrl(url)`. `checkUrl` allows `http:`/`https:` only, refuses the upload flags (they are already refused in the shim) and refuses a URL whose host is a refused IP literal.
- `server/src/shims/webapi.ts` `#send`:
  - with `rpcPolicy`, run `checkUrl` on every hop's URL;
  - make the request with `undici.fetch(url, { ..., dispatcher: rpcPolicy.dispatcher })`. Using undici's own `fetch` avoids mixing the npm undici's dispatcher with Node's bundled one;
  - a refusal returns `{ Item1: -1, Item2: '<policy message>' }` through the existing catch, with `describeFetchError` unchanged;
  - without a policy, the global `fetch` as today.
- **Proxy (0a-R3, recommended answer):** when `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY`/`HTTP_PROXY` are set (the image sets the first, `server/README.md` "Environment"), the dispatcher is an `undici.EnvHttpProxyAgent` with the same `connect` options. Its connect lookup sees the proxy's address, so for a proxied request `checkUrl` also resolves the target host and checks every address before handing the request to the proxy. That check is open to DNS rebinding between the resolve and the proxy's own connect, and `server/README.md` says so. If the owner chooses one of the alternatives in 13 §4.1 instead (refuse private ranges whenever a proxy is set, or rely on the proxy's policy), only this bullet and its test change.
- `server/test/rpc.test.ts:41-49`: the fixture's relative `'/auth/user'` becomes `'https://api.vrchat.cloud/api/1/auth/user'`.

**Tests**

- `server/test/address-policy.test.ts` (new): the classification table, IPv4-mapped forms, and the private-host list matched by name and by address.
- `server/test/webapi-shim.test.ts`, with local servers on `127.0.0.1` and a test resolver injected into `createPolicyDispatcher`:
  - a non-http scheme is refused;
  - `169.254.169.254` and `[::ffff:169.254.169.254]` are refused at the first hop and after a redirect from an allowed host;
  - the server's own port on loopback is refused, and another loopback port is allowed;
  - a LAN address is allowed by default;
  - with `VRCX_RPC_BLOCK_PRIVATE=1`, loopback and private addresses are refused, and a host in `VRCX_RPC_ALLOWED_PRIVATE_HOSTS` is allowed;
  - a resolver that answers a public address on the first call and `169.254.169.254` on the connect call is refused, which proves the address checked is the one connected to;
  - the cookie jar goes only to hosts it matches: a redirect to another domain carries no `Cookie`.
- `server/test/rpc-legitimate-calls.test.ts`: `Execute` to a localhost fake "OpenAI-compatible" `/models` and to a LAN-classed fake avatar provider succeed under the default policy.

**Docs**

- `server/README.md` "Environment": `VRCX_RPC_BLOCK_PRIVATE`, `VRCX_RPC_ALLOWED_PRIVATE_HOSTS`; under `HTTPS_PROXY`, how the policy behaves behind a proxy and that it is weaker there (0a-R3). "Security notes": what the default policy refuses, and that it is not a boundary between signed-in clients ([13 §4.1](../13-access-control.md) "Limit").
- AGENTS.md §1 diagram line "VRChat REST (undici + tough-cookie)": now true, so add "(client requests go through an undici dispatcher with an address policy)". §3.5: add the policy row ("Client `Execute`: address checked at connect, `server/src/address-policy.ts`"). §3.7: the connect-timeout row also covers the policy dispatcher.
- README "What this fork adds": none.

**Release / rollout**

- MINOR.
- Operators who want LAN isolation set `VRCX_RPC_BLOCK_PRIVATE=1`, plus `VRCX_RPC_ALLOWED_PRIVATE_HOSTS` for a LAN translation model or avatar provider.
- Rollback: redeploy.

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass
- [ ] `node server/scripts/check-deps.ts` passes; `pnpm install --frozen-lockfile` passes
- [ ] `docker build -f server/Dockerfile .` succeeds (the image installs `undici`)
- [ ] By hand behind `HTTPS_PROXY` (a local proxy): a VRChat call through a client succeeds and a metadata URL is refused
- [ ] `webapi-shim.test.ts` covers the proxied case as 0a-R3 decides: a target resolving to `169.254.169.254` is refused before the proxy is asked

---

### P0S-07 VRChat-host rule for the caches and the Discord-id table

- **Status: implemented** in 31eaa6ef, with dce5e39d pinning that `vrchatApiOrigin` follows the `AppDebug` upstream's auth store sets. As planned.
- **Spec:** 0.2, [13 §4.5](../13-access-control.md).
- **Depends on:** nothing logically. It edits `shims/webapi.ts` like P0S-05 and P0S-06, so merge it after P0S-06, or before P0S-05 and rebase them.

**Changes**

- `server/src/vrchat-origin.ts` (new): `vrchatApiOrigin()` returns `new URL(AppDebug.endpointDomain).origin` from `vrcx/src/services/appConfig.js`, so it follows the server's custom endpoint.
- `server/src/shims/webapi.ts`:
  - `#send` returns `{ result, finalUrl, stayedOnOrigin }`. `stayedOnOrigin` is false as soon as any hop's origin differs from `vrchatApiOrigin()`.
  - `Execute` passes these to `#observe(options, result, { finalUrl, trusted })`, where `trusted = stayedOnOrigin && new URL(finalUrl).origin === vrchatApiOrigin()`.
  - `#observe` returns at once when not trusted.
  - `recordFromResponseBody` moves from `#readBody` (`:232-235`) into `#observe`, behind the same check.
  - The observers receive `{ ...options, url: finalUrl }`, so `extractUsers`/`extractEntities` classify the URL actually fetched.
- `server/src/user-cache.ts` `recordFromResponse` (`:147`) and `server/src/entity-cache.ts` `recordFromResponse` (`:198`): no change to their path rules. Their doc comments say the shim only calls them for VRChat-origin responses.

**Tests**

- `server/test/webapi-shim.test.ts`, with the local fake VRChat as `AppDebug.endpointDomain` and a second local "other host":
  - a `users/usr_…` body from the other host stores no user, no entity and no Discord id;
  - a VRChat URL redirected to the other host stores nothing;
  - the other host redirected back to VRChat stores nothing (it left the origin);
  - a plain VRChat response still stores all three.
- `server/test/discord-ids.test.ts`, `user-cache.test.ts`, `entity-cache.test.ts`: the existing cases pass, and their fixtures now use the VRChat origin.

**Docs**

- `server/src/shims/webapi.ts` header and the `#observe` comment.
- `docs/external-api.md`, if it describes Discord ids: "learned from VRChat responses only".
- AGENTS.md: none. README: none.

**Release / rollout:** MINOR. Rows already planted by another host stay until overwritten; see risk R6. Rollback: redeploy.

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass

---

### P0S-08 `PRAGMA synchronous=FULL`, set explicitly

- **Status: implemented** in 899cf2d1. As planned.
- **Spec:** 0.3, [07 §5](../07-database-worker.md).
- **Depends on:** nothing. Can merge at any time.

**Changes**

- `server/src/shims/sqlite.ts` `open`, after `journal_mode` (`:120-125`): `this.#db.exec('PRAGMA synchronous=FULL')`, for read-only connections too, where it is harmless. Add a comment citing [03 §3 path 8](../03-guarantees.md): an acknowledged write must survive a power loss, and `NORMAL` under WAL does not guarantee it.

**Tests:** `server/test/sqlite-shim.test.ts`: `PRAGMA synchronous` reads back `2` on a file database and on a read-only open.

**Docs:** AGENTS.md §3.3, the PRAGMA sentence: add `synchronous=FULL`, set explicitly although it is the build's default.

**Release / rollout:** MINOR (server code), with no behaviour change. Batch it with any other MINOR.

**Done when**

- [ ] typecheck, lint, format:check, test:server pass

---

### P0S-09 Request hardening: Origin and content type; bearer-only `/api/import` and `/api/session/refresh`

- **Status: implemented** in 6709ba5c, then cb9f33cb and b0f87a07 (decision 0a-R7). Departure: `Sec-Fetch-Site` is authoritative when present (`same-origin` passes, anything else is refused, whatever `Origin` says), and `Origin` against `expectedOrigin` is only the fallback. As planned, a TLS-terminating proxy that keeps `Host` without `--trust-proxy` (Caddy's default) and `pnpm run dev-web` refused every browser request. Browsers send the header only to HTTPS and `localhost` origins, so `VRCX_PUBLIC_ORIGIN` matters only for plain-HTTP access through a proxy that rewrites `Host`; R7 shrinks to that case.
- **Spec:** 0.4, first part ([13 §4.7](../13-access-control.md): "Origin and content type", the bearer-only `PUT /api/import` and the bearer-only `/api/session/refresh`). Scenario S37, apart from revocation.
- **Depends on:** nothing in this plan.

**Changes**

- `server/src/request-origin.ts` (new):
  - `expectedOrigin(req, { secure, trustProxy })`:
    - `VRCX_PUBLIC_ORIGIN` (normalised by `new URL(...).origin`; an invalid value throws at `serve` start);
    - otherwise, under `trustProxy`, `${X-Forwarded-Proto}://${X-Forwarded-Host}` when both are present;
    - otherwise `${secure ? 'https' : 'http'}://${Host}`.
  - `refuseCookieRequest(req, ctx): string | null`. It applies when the request carries no `Authorization: Bearer` and does carry the `vrcx_session` cookie (`SESSION_COOKIE_NAME`, `http-auth.ts:219`), and the method is not `GET`/`HEAD`, or the request is a WebSocket upgrade. Then:
    - an `Origin` must equal `expectedOrigin`;
    - with no `Origin`, `Sec-Fetch-Site: same-origin` is required;
    - a request with a body (`content-length > 0` or `transfer-encoding`) must have `Content-Type: application/json`, parameters allowed.
- `server/src/http-auth.ts`: add `readBearerToken(req)`, which returns only the `Authorization: Bearer` value.
- `server/src/http-server.ts`:
  - In `handleRequest`, before the first route that needs a session (before `/api/keys`, `:807`), for every `url.pathname.startsWith('/api/')`: run `refuseCookieRequest`, and on refusal answer 403 `{ ok: false, error: 'Cross-origin request refused' }`. The unauthenticated routes (`/api/login`, `/api/web/login`, `/api/totp/*`, `/api/oidc/*`) are only affected when a session cookie is present and the request is cross-origin, which a legitimate browser never sends.
  - In `handleUpgrade` (`:678`), the same check before `validateSession`; on refusal, `HTTP/1.1 403` and destroy.
  - `/api/session/refresh` (`:949-957`) reads `readBearerToken(req)`; a cookie-only request gets 401.
  - `PUT /api/import` (`:985`) reads `readBearerToken(req)` in place of `readSessionToken(req)`; a cookie-only request gets 401. Its only caller sends `Authorization: Bearer` with `application/octet-stream` (`overlay/src-electron/headlessTransfer.js:86-95`), so the desktop's switch to headless is unchanged, and a web page cannot replace the server's database ([13 §4.7](../13-access-control.md)).
- `server/src/cli.ts`: validate `VRCX_PUBLIC_ORIGIN` at `serve` start, beside `assertUpdateRepoEnv()`, and add it to the `--help` environment list (`:161` area).

**Tests**

- `server/test/request-origin.test.ts` (new): the `expectedOrigin` precedence table, and `refuseCookieRequest` for each method, header and bearer combination.
- `server/test/http-server.test.ts`, S37 as an integration test:
  - a cookie `POST /api/rpc` with a foreign `Origin` gets 403; the same with a bearer token gets 200;
  - same-origin, and `Sec-Fetch-Site: same-origin` with no `Origin`, are accepted;
  - a non-JSON `Content-Type` gets 403;
  - the same rules for `POST /api/keys`, `DELETE /api/keys/{id}` (with `apiEnabled`), `/api/web/session/refresh` and `/api/logout`;
  - a cookie WebSocket upgrade to `/api/stream` with a foreign `Origin` is refused;
  - with `VRCX_PUBLIC_ORIGIN=https://vrcx.example.org`, that `Origin` is accepted while `Host` is `127.0.0.1:port`;
  - under `trustProxy`, `X-Forwarded-Host` is used;
  - `POST /api/session/refresh` with only the cookie gets 401, and with a bearer token returns a new token;
  - `PUT /api/import` with only the cookie gets 401 and stages nothing; with a bearer token it is accepted as today.
- `server/test/web-bootstrap.test.ts` and `server/test/http-server-gate.test.ts` still pass. The browser bootstrap sends `Content-Type: application/json` (`client-web/bootstrap.ts:336-341`).

**Docs**

- `server/README.md`:
  - "Environment": `VRCX_PUBLIC_ORIGIN`;
  - the reverse-proxy section: set `VRCX_PUBLIC_ORIGIN` or forward `X-Forwarded-Host` when the proxy rewrites `Host` (nginx's `proxy_set_header Host $proxy_host`);
  - "Security notes": state-changing cookie requests must be same-origin JSON; `/api/import` and `/api/session/refresh` take only a bearer token.
- `server/src/cli.ts` `--trust-proxy` help (`:131`): it now also honours `X-Forwarded-Host` for the Origin check.

**Release / rollout**

- MINOR. The release notes tell operators behind a `Host`-rewriting proxy to set `VRCX_PUBLIC_ORIGIN` before upgrading. Otherwise every browser RPC is refused with 403. The desktop is not affected (bearer).
- Rollback: redeploy.

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass
- [ ] By hand: the browser client works directly and behind a local nginx with `proxy_set_header Host $proxy_host` and `VRCX_PUBLIC_ORIGIN`; the desktop client launches and refreshes its session

---

### P0S-10 Revocations survive a restart; sockets close with their session and follow a refresh

- **Status: implemented** in 7566eb56, 5b526b34, 444be1b3 and 81d4b034. Departures (decision 0a-R8): for 30 seconds after a refresh, refreshing the old token again returns the same new token, so tabs refreshing together keep one session; a logout with the old token in that window ends the new one too. Revocation and its listeners run before the database write is awaited, and a second revocation of the same token does nothing, so a logout and a refresh racing cannot leave sockets open. Revocations load before the server accepts any request. The import carries them in one transaction and keeps its original error if the rollback fails.
- **Spec:** 0.4, second part ([13 §4.7](../13-access-control.md) from "Sockets end with their session", [07 §7](../07-database-worker.md) `revoked_session`). Scenario S37, revocation part.
- **Depends on:** P0S-09 (same files; independent logic).

**Changes**

- `server/src/http-auth.ts`:
  - Add `ensureRevokedSessionTable()`: `CREATE TABLE IF NOT EXISTS revoked_session (jti TEXT PRIMARY KEY, exp INTEGER)` through `sqliteService` (`vrcx/src/services/sqlite.js`), as `discord-ids.ts:19` does, so phase 1's worker carries it with no change ([07 §7](../07-database-worker.md)).
  - Add `loadRevokedSessions(handle)`: create the table, delete rows with `exp < now`, and fill `revokedTokenIds` (`:74`).
  - `destroySession` (`:208`): after adding to the set, `INSERT OR IGNORE` the `jti` and `exp`, then notify revocation listeners. It takes an optional `replacedBy` token: a refresh passes the new one, and then the listeners are told the session was replaced, not ended.
  - Add `onSessionRevoked(listener)` and `onSessionReplaced(listener)`. Export `readSessionClaims(handle, token)`, which returns `{ jti, exp }` or null, for tagging.
- `server/src/http-server.ts`, `sendNewSession` (`:325-336`): return the token it creates, so the two refresh routes (`:949-957`, `:966-975`) can pass it to `destroySession` as `replacedBy`. Today they destroy the old session first; they now create the new one first, then destroy the old one with `replacedBy`, then send the reply.
  - Rewrite the header's "Logout revocation is best-effort" paragraph (`:47-53`).
- `server/src/http-server.ts`:
  - `createHttpServer` calls `loadRevokedSessions(handle)` once `ready` resolves, or at once without `ready`.
  - In `handleUpgrade`, tag each socket (stream and agent) with `sessionJti`/`sessionExp` from `readSessionClaims`.
  - Register `onSessionRevoked(jti => close every socket in wss.clients with that jti, code 4005, reason 'Session ended')`, for logout.
  - Register `onSessionReplaced((oldJti, { jti, exp }) => re-tag every socket with oldJti to the new jti and exp)`. A refresh moves the sockets and closes none: each browser tab's launch calls `/api/web/session/refresh` (`client-web/bootstrap.ts:336`), which sets the new cookie for every tab of that browser, and closing the old session's sockets would close every other tab's stream and run upstream's full reconnect refresh (`vrcx/src/services/websocket.js:98`; [13 §4.7](../13-access-control.md)).
  - Run a 60 s `setInterval` (`unref`) that closes sockets whose `sessionExp` has passed, with 4005. A per-socket timer would not work: 180 days exceeds `setTimeout`'s range. `closeSockets` clears the interval.
- `server/src/db-import.ts`: when swapping in an imported database, copy the current `revoked_session` rows across, beside `SERVER_OWNED_CONFIG_KEYS` (`:303`). Otherwise an import revives revoked tokens.

**Tests**

- `server/test/http-auth.test.ts`: a destroyed session stays refused after a new `openDatabase` on the same file, `loadRevokedSessions` and a fresh module state (`vi.resetModules()`); expired rows are pruned at load.
- `server/test/http-server.test.ts`:
  - a stream socket opened with token A is closed with 4005 when `/api/logout` revokes A;
  - a socket opened with token B stays open;
  - after `/api/web/session/refresh` from A to B, a socket opened with A stays open, and is closed with 4005 when B is revoked; the same for `/api/session/refresh` with a bearer token;
  - the expiry sweep closes a socket whose `exp` has passed (fake timers).
- `server/test/db-import.test.ts`: revoked rows survive an import.

**Docs**

- AGENTS.md §6.3, the expected schema differences: add `revoked_session` to the server-created tables.
- `server/README.md` "Security notes": logout and refresh revocations persist across restarts, and sockets of a revoked or expired session are closed.

**Release / rollout**

- MINOR. The new table is additive; an older server ignores it ([10 §2](../10-delivery-plan.md) "Rolling back a phase-0 MINOR"). Rollback: redeploy; revocations then lapse on the next restart, as today.
- Every browser launch revokes the previous cookie session (`/api/web/session/refresh`). The other open tabs' sockets are re-tagged to the new session and stay open.
- After a 4005 (logout or expiry), clients have no special handling in phase 0: upstream's reconnect tries the browser's current cookie or the desktop's current token, gets 401 if that session has ended too, and shows errors until reloaded, as after a logout today. From phase 2 the sync link treats 4005 as signed out ([13 §4.7](../13-access-control.md), [04 §2](../04-sync-channel.md)).

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass
- [ ] By hand: with two browser tabs, a reload of one leaves the other's stream open (no reconnect, no Refresh burst); logging out in one closes the other's stream with 4005; the desktop client survives a launch-time refresh

---

### P0S-11 Web bundle: serve only an installed bundle of the server's MINOR

- **Status: implemented** in a8e48c4b. Addition: 0123b9c2 makes `/api/update-info`'s `webClient` name the installed bundle only while it is the one served, and null when the image's own is.
- **Spec:** 0.6.
- **Depends on:** nothing. Can merge at any time.

**Changes**

- `server/src/web-bundle.ts` `getWebClientRoots()` (`:106-121`):
  - read `readInstalledWebBundle()` (`:84`) and `parseForkTag` its `tag`;
  - compare MAJOR.MINOR with `parseForkTag(buildServerVersion(readForkVersion(), readVersion()))` (`server/src/globals.ts`, as `update-release.ts:177-179` does);
  - if they differ, or the installed tag is unknown, return only the image's bundle (`BUNDLED_WEB_CLIENT_DIR`). `previous/` is skipped as well: its chunks belong to the same mismatched line.
  - Cache the decision keyed by the state file's mtime, so the per-request call (`http-server.ts:164`) does not parse JSON each time. Log once per mismatch at `info`.
- The next update check replaces `current/` with a bundle of the right MINOR, as today (`shouldApplyWebBundle`, `:176`).

**Tests:** `server/test/web-bundle.test.ts`:

- an installed tag of another MINOR: roots are the image's only;
- an unreadable state: the image's only;
- the same MINOR: `current`, `previous`, image, as today;
- after a new install of the right MINOR, `current` is served again.

**Docs:** `web-bundle.ts` header (the "Why this exists" paragraph); AGENTS.md §1 "Who owns what", the "Served web client bundle" row: "only a bundle of the server's own MINOR".

**Release / rollout:** MINOR. Rollback: redeploy. An older server ignores the rule and serves `current/` as before.

**Done when**

- [ ] typecheck, lint, format:check, test:server, coverage delta pass
- [ ] By hand: install a bundle, bump `server/VERSION`'s MINOR locally, restart, and the image's bundle is served

---

## Order and parallelism

```
P0T-01 (phase-0b, 0.14) first
P0S-01                                      (independent)
P0S-02 ─► P0S-04 ─► P0S-05 ─► P0S-06 ─► P0S-07
P0S-08                                      (before phase-1's P1-01)
P0S-09 ─► P0S-10                            (parallel with the P0S-04 chain)
P0S-11                                      (any time)
```

The order is by dependency, not urgency: the items are rated low ([13 §1.3](../13-access-control.md)), so nothing here jumps the queue.

- P0T-01, the release planner, merges before every PR here, so the planner classes them correctly ([10 §2](../10-delivery-plan.md)).
- P0S-04 needs P0S-02 (it absorbs P0S-02's key check). Start that chain early, because the most later work waits on it: phase 3 and phase 5 build on `server/src/rpc-access.ts` and its read function, and phase 2 on its method lists ([phase-3](phase-3-commit-gate.md), [phase-5](phase-5-snapshot-and-docs.md), [phase-2](phase-2-sync-channel.md) prerequisites).
- P0S-05, P0S-06 and P0S-07 all edit `server/src/shims/webapi.ts`. Keep them in that order to avoid rebases; P0S-07 may move ahead of P0S-05 if it is ready first.
- P0S-08 merges before phase-1's P1-01, which moves `server/src/shims/sqlite.ts` ([phase-1](phase-1-database-worker.md) prerequisites).
- P0S-01, P0S-04 and the rest of the 0.1c chain merge before phase-1's P1-07, which edits `server/src/rpc.ts`.
- P0S-09 and P0S-10 merge before phase 4's P4-02, which relies on the bearer-only `/api/session/refresh` ([phase-4](phase-4-device-channel.md) prerequisites).
- P0S-01, P0S-08, P0S-11 and the P0S-09 → P0S-10 pair touch other files and can run alongside the 0.1c chain. P0S-01 and P0S-02 both edit `server/src/rpc.ts`, in different branches of `dispatchRpc`; whichever merges second rebases.
- Nothing here waits on the rest of phase-0b. Phase-0b's 0.11c PR turns the S36, S37, S42, S43 and S44 scenarios into ordinary tests once the PRs they need have merged ([09 §1](../09-tests.md)).

## Phase acceptance (this plan's share of [10 §2](../10-delivery-plan.md) phase 0 "Accept")

| Acceptance item                                                                              | Delivered by                                                                                                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| S42 passes                                                                                   | P0S-01 (patch, prefix rule, type checks, integration test, fail-closed scan); scenario version with phase-0b 0.11a/0.11c |
| S44 passes                                                                                   | P0S-02; scenario version with phase-0b 0.11a/0.11c                                                                       |
| S36 passes                                                                                   | P0S-04 (allow-lists, one read function, relay, the token route), P0S-05 (`savedCredentials`)                             |
| S43 passes                                                                                   | P0S-05 (server side); the client flows with phase-0b 0.11b/0.11c                                                         |
| S37 passes                                                                                   | P0S-09 (Origin, content type, bearer-only import and refresh), P0S-10 (`revoked_session`, 4005, refresh re-tags)         |
| Every legitimate call in [13 §3](../13-access-control.md) passes                             | P0S-04 `rpc-legitimate-calls.test.ts` and `rpc-client-calls.test.ts`, extended by P0S-05                                 |
| The `synchronous` setting has a test                                                         | P0S-08                                                                                                                   |
| VRChat-host rule (0.2)                                                                       | P0S-07                                                                                                                   |
| `parameterise-user-queries.patch` applies; the scan passes with every reviewed entry classed | P0S-01                                                                                                                   |
| Web bundle MINOR match (0.6)                                                                 | P0S-11                                                                                                                   |

S36's `request.status` and settings-snapshot paths do not exist in phase 0; S36 checks the getters and the relay ([13 §4.3](../13-access-control.md)). They arrive in phase 2 (from 2.7) and in task 5.1, and must call `readConfigForClient` from P0S-04. The phase-2 and phase-5 plans own those tests.

## Risks and open questions

- **R1 (decided 9 December 2026, the owner: 0a-R1).** `getAvatarHistory` is covered: in the patch, the RPC type checks and S42. Done in P0S-01.
- **R2 (decided 9 December 2026, the owner: 0a-R2).** `initUserTables` accepts a well-formed id that equals `currentUser.id` or that the server's own `auth/user` call returns, so switching saved accounts works. Cost: one VRChat request per `initUserTables` whose id differs from `currentUser.id`, at most once per client login. Done in P0S-01.
- **R3 (moot, 0a-R3).** The address policy behind `HTTPS_PROXY`. The policy was built with the recommended pre-check, then dropped (0a-R5, 9 December 2026, the owner), so there is nothing left to decide.
- **R4 (decided 9 December 2026, the owner: 0a-R4, as recommended).** What a write to a read-only key returns. Done in P0S-04: `enablePrimaryPassword` and `VRCX_databaseVersion` reply ok, store nothing and log; `VRCX_forkUpdateRepo` is refused with an error; the shims never cache the first two ([13 §4.2](../13-access-control.md)).
- **R5.** A refresh re-tags sockets instead of closing them. Whoever holds session A can refresh it anyway, so this gives nothing away ([13 §4.7](../13-access-control.md)). The risk is a socket the re-tag misses: it would keep the old `jti`, so a later logout of the new session would not close it, though the expiry sweep still would. P0S-10's tests cover both refresh routes and both socket kinds (stream and agent).
- **R6.** Users, entities or Discord ids already planted by another host before P0S-07 stay until VRChat overwrites them. A clean-up is not specified. One option is a `server` CLI command to clear `discord_ids` rows not seen in a VRChat response, but there is no provenance column. The owner decides whether to clear `discord_ids` once at upgrade.
- **R7.** The P0S-09 Origin rule breaks plain-HTTP deployments behind a proxy that rewrites `Host`, until the operator sets `VRCX_PUBLIC_ORIGIN` or forwards `X-Forwarded-Host` under `--trust-proxy`. Over HTTPS or on `localhost` the browser's `Sec-Fetch-Site` decides and nothing is needed (0a-R7). The release notes must say so before the image is pulled.
- **R8 (gone with P0S-06).** `undici` from npm and Node's bundled undici differed in version. With the address policy dropped, client and server calls both use the global `fetch`, and `undici` is not a server dependency.
- **R9.** The patch must apply at every upstream sync until upstream takes it. Its three spec sites and two scan-found sites are small and local; a conflict is resolved from the patch message (AGENTS.md §6.1). If upstream rewrites one of these methods with its own binding, the hunk is dropped and the scan confirms the result.

## Spec discrepancies

Items 1 to 15 were found while planning. The spec was corrected on 9 December 2026; each item says whether that fixed it. Items 16 to 19 were found while bringing this plan in line with the corrected spec, and were fixed in the spec the same day, with what was built. None is open.

1. **A fourth injection route, `getAvatarHistory`.** Fixed in the spec, 9 December 2026: [13 §1.1, §4.4](../13-access-control.md), S42, [appendix A §8](../appendix-a-database-methods.md) and [10 §2](../10-delivery-plan.md) 0.1a cover it, in the patch and the type checks (decision 0a-R1).
2. **The scan's classes.** Fixed in the spec, 9 December 2026: [13 §4.4](../13-access-control.md) has the "escaped by the method" class and the bound-parameter-name class, and the rule is now "no argument reaches SQL text except the table prefix". Items 16 and 17 are what that rule still finds.
3. **`friendNumber`, integer or finite.** Fixed in the spec, 9 December 2026: [10](../10-delivery-plan.md) 0.1a, [09](../09-tests.md) S42 and [13 §4.4](../13-access-control.md) all say integer.
4. **Where the bearer-only refresh lands.** Fixed in the spec, 9 December 2026: [13 §4.7, §4.8](../13-access-control.md) put it in 0.4.
5. **`/api/health` before 2.8.** Fixed in the spec, 9 December 2026: [13 §4.2, §4.6](../13-access-control.md) and [10](../10-delivery-plan.md) 0.1b say "logged at start; shown in `/api/health` from 2.8".
6. **`initUserTables` against account switching.** Fixed in the spec, 9 December 2026: [13 §4.4](../13-access-control.md) accepts the id the server's own `auth/user` call returns (decision 0a-R2).
7. **The client-shim tests' path.** Fixed in the spec, 9 December 2026: [13 §6](../13-access-control.md) names `server/test/client-config-shim.test.ts`.
8. **`GET <VRChat endpoint>/auth` with differing endpoints.** Fixed in the spec, 9 December 2026: [13 §4.1](../13-access-control.md) matches the server's endpoint and any `/api/1/auth` path.
9. **`/api/import` and the content-type rule.** Fixed in the spec, 9 December 2026: [13 §4.7](../13-access-control.md) makes `PUT /api/import` bearer-only (P0S-09).
10. **Read-only keys.** Decided on 9 December 2026 as recommended (0a-R4, [13 §4.2](../13-access-control.md), [10 §8](../10-delivery-plan.md)).
11. **The proxy case.** Moot: the address policy was dropped on 9 December 2026 (0a-R5, [13 §4.1](../13-access-control.md), [10 §8](../10-delivery-plan.md)).
12. **4005 handling and refresh.** Fixed in [13 §4.7](../13-access-control.md), 9 December 2026: a refresh re-tags sockets, and clients' reaction to 4005 is stated. [10 §2](../10-delivery-plan.md)'s 0.4 row said each `/api/web/session/refresh` "revokes the session the browser's other open tabs use, so their sockets close with 4005 and reconnect". Fixed in the spec, 9 December 2026: 10's 0.4 row now says a refresh re-tags the sockets and only logout and expiry close them, and states the 30-second replay window (0a-R8).
13. **`revoked_session` bookkeeping.** Fixed in the spec, 9 December 2026: [13 §4.7](../13-access-control.md) and [10](../10-delivery-plan.md) 0.4 add it to AGENTS.md §6.3 and carry it across an import.
14. **0.6's unreadable state and `previous/`.** Fixed in the spec, 9 December 2026: [10](../10-delivery-plan.md) 0.6.
15. **S36 in phase 0.** Fixed in the spec, 9 December 2026: [13 §4.3](../13-access-control.md) and [10 §2](../10-delivery-plan.md) phase 0 "Accept" check `request.status` from 2.7.
16. **`deleteGameLogInstance` puts an argument into SQL text.** `deleteGameLogInstance(input)` interpolates `input.events.join(',')` unquoted (`vrcx/src/services/database/gameLog.js:1597`), and it is callable over RPC (not refused by `rpc-db-policy.ts`; a `user` writer in [appendix A](../appendix-a-database-methods.md) §1). A crafted entry can widen the `DELETE` to every join/leave row, or add a subquery. Neither [13 §1.1, §4.4](../13-access-control.md) nor [10 §6.1](../10-delivery-plan.md) lists it, but the scan's rule fails on it. This plan binds `@e0…` in the patch and adds a type check (integers). Fixed in the spec, 9 December 2026: 13 §1.1 and §4.4, 10 0.1a and §6.1, S42 and appendix A §4 and §8 list it.
17. **`lookupNotificationDatabase`'s `maxEntries` reaches SQL text.** `LIMIT ${maxEntries}` (`notifications.js:68`). Today `SIZE_ARGUMENTS` clamps it over RPC (`server/src/rpc-db-policy.ts:48`), so it is safe, but the spec's scan has no "clamped" class and its rule allows no argument but the prefix. This plan binds `@maxEntries` in the patch, a one-line change. Fixed in the spec, 9 December 2026: 13 §1.1 and §4.4, 10 0.1a and §6.1, and appendix A §4 and §8 list it as bound; the scan has no "clamped" class.
18. **`getAvatarHistory`'s `limit`: refused or clamped.** [13 §4.4](../13-access-control.md) and [appendix A §8](../appendix-a-database-methods.md) clamp it, and a missing one keeps the default; [09](../09-tests.md) S42 says a `limit` "that is not a positive integer" is refused, and [10](../10-delivery-plan.md) 0.1a says it must be "an integer". This plan clamps, as `limitDbArguments` does for every other size argument. Fixed in the spec, 9 December 2026: 09 S42 and its access-control row, 10 0.1a and 05 §1 say clamped (0a-R10).
19. **10 0.1a still lists `gameLog.js:490` as an escaped value.** The patch binds `getAllUserStats`'s display names, so after it that line is gone and the reviewed table has no entry for it. [13 §4.4](../13-access-control.md) already leaves it out. Fixed in the spec, 9 December 2026: 10 0.1a and 05 §1 no longer list it.
