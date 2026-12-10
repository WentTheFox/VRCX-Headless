# Phase 0b plan: tooling, test harness and spikes

Implementation plan for the tooling half of phase 0 of the [single-owner sync spec](../README.md). It adds the checks phase 0 still lacks (coverage of the fork's TypeScript, the fork lint rules, the facade check, knip, dependency-cruiser, actionlint, zizmor, the contract tests, the release planner's wire rule, dependency review and decision records), builds the test harness (server, headless client, device) with scenarios S1 to S44, and runs the three offline spikes SP4, SP6 and SP8 plus SP5's one-copy check. The security fixes of phase 0 (0.1a to 0.4, 0.6) are in [phase-0a-security.md](phase-0a-security.md). The spec says what and why; this file says how, one pull request at a time.

- **Spec tasks:** 0.5, 0.7, 0.8, 0.9, 0.10, 0.11a, 0.11b, 0.11c, 0.12, 0.13 (SP4, offline), 0.14, 0.15, 0.16 (SP6, SP8) ([10 §2, phase 0](../10-delivery-plan.md)).
- **Prerequisites:** none from other plans. Two coordination points with phase-0a: the scenario files for S36, S37 and S42 to S44 (P0T-18), and the fail-closed scans that 0.1a and 0.1c write (P0T-19): 0.1a's database scan, whose rule is that no method argument reaches SQL text except the table prefix ([13 §4.4](../13-access-control.md)), and 0.1c's access-list scan. See §4.
- **Must finish before phase 1 starts:** P0T-14 (SP4), whose answer decides D12's fallback ([10 §2](../10-delivery-plan.md), item 0.13).
- **Release kinds:** as [10 §1](../10-delivery-plan.md) now states, tooling is "none" only after 0.14: today's planner classes root tooling files as server changes (§5, item 1). P0T-01 fixes that first. After it, every PR here is **none**, except P0T-04 and P0T-05 (as derived: MINOR if a lint fix touches `server/src/**`, PATCH if only client code) and P0T-12 (MINOR: it changes `server/hooks.mts` and `server/register-hooks.mts`, which the image loads). P0T-07 changes the root `package.json` and `pnpm-lock.yaml`; its kind depends on decision P0T-D1 (§4).

**Standard checks.** Every PR's "Done when" includes these, from the repository root, after `pnpm run vrcx:apply`:

```bash
pnpm run typecheck
pnpm run lint && pnpm run format:check
pnpm run test:server
pnpm test
node scripts/check-upstream-format.mts
pnpm run vrcx:check
node scripts/coverage.mts --base=main
```

## 1. Pull requests

### P0T-01 Release planner: wire modules are MINOR, tooling is no release

Spec: 0.14. Depends on: nothing. First, so the tooling PRs after it cut no release.

**Changes**

- `server/scripts/release-plan.ts`:
  - New `WIRE_PATTERNS`, checked in `classifyFile` (`:127-137`) after `IGNORED_PATTERNS` and before `CLIENT_ONLY_PATTERNS` (`:97-113`), returning `'server'`. Entries, each with a comment naming the spec item that creates or changes the path:
    - `/^shared\//`: the protocol and the link (2.1, 2.3). Today it is MINOR only by falling through; this makes it explicit.
    - `/^client-(?:web|desktop)\/shims\/(?:rpc-client|agent-rpc)\.ts$/`: the client half of the RPC codec today ([08 §2](../08-structure-and-tooling.md)).
    - `/^client-(?:web|desktop)\/shims\/database\.ts$/`: the client gate (3.2, [05 §1](../05-commit-gate.md)).
    - `/^client-desktop\/device\//`: the reader and the outbox (4.4, [08 §1](../08-structure-and-tooling.md)).
    - `/^src-electron\/serverConnection\.js$/`: the Electron half of the transport (2.4, [10 §6.1](../10-delivery-plan.md)). This is the path after `expandPatchFiles` maps `overlay/src-electron/serverConnection.js`.
  - `IGNORED_PATTERNS` (`:72-88`) gains the fork's root tooling, which the image never loads: `/^scripts\//`, `/^\.githooks\//`, `/^tsconfig(?:\.[\w-]+)?\.json$/`, `/^knip\.(?:json|ts)$/`, `/^\.dependency-cruiser\.[cm]?js$/`, `/^server\/vitest(?:\.[\w-]+)?\.config\.ts$/`, `/\.d\.ts$/`. Each with a one-line reason.
  - The header comment above `CLIENT_ONLY_PATTERNS` says why a wire module is MINOR even though it is client code: a PATCH would let a client speak a protocol its server does not.
  - Not changed: root `package.json` and `pnpm-lock.yaml` stay server changes until P0T-D1 is decided.
- The protocol-version bump on every MINOR, and `hello` carrying MAJOR.MINOR, belong to 2.1 and phase 2; nothing exists to bump yet. The test below pins the path rule they rely on.

**Tests**

- `server/test/release-plan.test.ts`, `describe('classifyFile')`: a new case "classes wire modules as server changes even under client paths" for one file per pattern (`shared/protocol/schemas.ts`, `shared/link/link.ts`, `client-web/shims/rpc-client.ts`, `client-desktop/shims/agent-rpc.ts`, `client-web/shims/database.ts`, `client-desktop/device/outbox.ts`, `src-electron/serverConnection.js`); and the existing client-only case (`:95-111`) drops `client-desktop/shims/database.ts`, which moves to the new case. A second new case: the tooling paths above return `'none'` (`scripts/coverage.mts`, `scripts/git-hooks.mts`, `tsconfig.json`, `tsconfig.upstream-contract.json`, `knip.json`, `.dependency-cruiser.cjs`, `server/vitest.config.ts`, `server/vitest.integration.config.ts`, `server/src/upstream/game-log.d.ts`, `.githooks/pre-push`).
- `describe('planning against a repository')`: one case where a commit touches only `client-desktop/device/reader.ts` plans a MINOR.

**Docs**

- `docs/release.md` §10 "Server/Docker versioning" (`:14-21`): the MINOR line names the wire modules; the PATCH line says client code outside them; a sentence on the ignored tooling paths.
- AGENTS.md: none (§10 points at `docs/release.md`).

**Release / rollout:** none (`server/scripts/**` and tests are ignored). Rollback: revert.

**Done when**

- [ ] Standard checks.
- [ ] `pnpm exec vitest run --config server/vitest.config.ts release-plan` passes.
- [ ] `node server/scripts/release-plan.ts` (dry run, as `release-plan.yaml` calls it) on this branch plans no release.

### P0T-02 Coverage measures the fork's TypeScript

Spec: 0.5. Depends on: P0T-01 (so the `scripts/` change cuts no release).

**Changes**

- `scripts/coverage.mts`, the `server` suite (`:36-50`):
  - `include` becomes `server/src/**/*.ts`, `server/scripts/**/*.ts`, `server/*.ts`, `server/*.mts`, `client-web/**/*.ts`, `client-desktop/**/*.ts`, `scripts/**/*.{ts,mts}` and `vrcx/src/plugins/interopApi.js` (kept, with its comment). `shared/**/*.ts` is added by 2.1, with a TODO naming it.
  - New `exclude` list passed as `--coverage.exclude=…`: `**/*.test.ts`, `server/test/**`, `**/*.d.ts`, `server/vitest*.config.ts`. Vitest's defaults are replaced when `exclude` is passed, so the list is complete on its own.
  - `thresholds`: re-measured on the first run that measures TypeScript and set about 1.5 points under, as the header comment (`:22-27`) describes. The comment gets the new figures and date.
- `scripts/check-coverage-delta.mts`: no logic change. Its header (`:15-17`) gains one line: the suites' `include` must list every fork extension, or the check skips that file without saying so.

**Tests:** none new. The run itself is the test: the summary must list `server/src/rpc.ts` and `client-web/shims/config.ts`.

**Docs:** `docs/development.md` "Test and check" (`:65-77`): the coverage line says it covers the fork's TypeScript.

**Release / rollout:** none. Rollback: revert; floors return to their old values.

**Done when**

- [ ] Standard checks, with `node scripts/coverage.mts --base=main` passing at the new floors.
- [ ] `coverage/server/coverage-final.json` lists more than 100 `.ts` files.
- [ ] The PR description records the old and new floors.

### P0T-03 Decision records, dependency review and a weekly audit

Spec: 0.15. Depends on: nothing.

**Changes**

- `docs/decisions/README.md` (new): what a record is (MADR 4, [08 §5](../08-structure-and-tooling.md) row "Decisions"), numbering `NNNN-title.md`, status values (`accepted`, `superseded by NNNN`, `proposed`), and the rule that each open decision of [10 §8](../10-delivery-plan.md) gets its record when taken.
- `docs/decisions/0000-template.md` (new): the MADR 4 short template.
- One record per decision already taken, each linking its spec section: `0001-server-processes-game-log-lines.md` (D1), `0002-catch-up-quietly.md` (D5), `0003-typescript-for-fork-modules.md` (D6, status "overtaken by 3aaee292"), `0004-workspace-package-and-shared-folder.md` (D7), `0005-old-print-clean-up-on-the-server.md` (D9), `0006-database-worker-first.md` (D10), `0007-commit-the-spec-folder.md` (D11, met), `0008-keep-the-chosen-plan.md` (D12, with its fallback and SP4 as the trigger). D4's record, `0018-temporary-auto-accept-list-on-the-server.md`, was written when the owner decided it on 10 December 2026. D2, D3, D8 and D13 are not written until the owner decides them.
- `.github/workflows/dependency-review.yaml` (new): on `pull_request` to `main`, `actions/dependency-review-action` pinned by commit SHA like the other workflows, `fail-on-severity: high`, `permissions: contents: read`.
- `.github/workflows/audit.yaml` (new): `schedule` weekly (Monday 06:00 UTC) and `workflow_dispatch`; checkout, `pnpm/action-setup`, `actions/setup-node`, `./.github/actions/install-deps`, then `pnpm audit --audit-level=high`. On failure it opens or updates one issue titled "Weekly pnpm audit" with `gh issue` (`permissions: contents: read, issues: write`). It does not gate pull requests ([08 §5](../08-structure-and-tooling.md) row "Supply chain").

**Tests:** none. The first run of each workflow is linked in the PR.

**Docs**

- AGENTS.md §1 "Repository layout": a row for `docs/decisions/` (ours; one MADR record per decision of the spec).
- `docs/development.md` "Pull requests": one line on dependency review.

**Release / rollout:** none. Rollback: delete the workflows.

**Done when**

- [ ] Standard checks (`format:check` covers the new Markdown and YAML).
- [ ] `dependency-review` runs green on this PR; `audit.yaml` run by hand once, its result linked.

### P0T-04 Fork lint rules, part 1: correctness and promises

Spec: 0.7 (first half). Depends on: nothing.

**As built (9 December 2026), where it departs from the list below:** oxlint 1.86 does not accept `categories` inside an override, so the categories are set at the top level, which lints only fork code (`vrcx/` and `overlay/` are ignored there and use upstream's config). `typescript/no-base-to-string` is a warning: the fork turns untyped input into strings with `String()` on purpose. `vitest/valid-expect` allows two arguments (Vitest's message), and `promise/always-return` ignores the last callback of a chain.

Measured on this tree with the installed oxlint 1.86.0 over `server client-web client-desktop scripts`: the `correctness` category raises 295 findings and `suspicious` 419, but 174 and 178 of them are two type-aware rules that report once per file "requires `strictNullChecks`" (`typescript/no-useless-default-assignment`, `typescript/no-unnecessary-boolean-literal-compare`), which the loose project cannot satisfy. The promise rules raise 4 `no-floating-promises` and 12 `no-misused-promises`. The work is split in two PRs so each stays reviewable.

**Changes**

- `oxlint.config.mts`: a new entry in `overrides` for fork paths, `files: ['server/**', 'shared/**', 'client-web/**', 'client-desktop/**', 'scripts/**']`, with:
  - `categories: { correctness: 'error' }` (the top-level `correctness: 'off'` at `:17-19` stays for anything else the root config sees).
  - `typescript/no-useless-default-assignment: 'off'` and `typescript/no-unnecessary-boolean-literal-compare: 'off'`, each with a comment: they need `strictNullChecks`, which the fork's project does not set (AGENTS.md §1, "Language").
  - `typescript/no-floating-promises: 'error'`, `typescript/no-misused-promises: 'error'`, `promise/always-return: 'error'`, `promise/no-promise-in-callback: 'warn'`. `typeAware: true` is already on (`:4-8`).
  - The `vitest/*` correctness rules apply to test files only through the existing test override (`:155-163`); `vitest/require-mock-type-parameters` (79 findings) is turned off with a reason (the loose project gives untyped mocks no benefit).
- Fixes, file by file, from `pnpm run lint`. The known promise sites: `client-web/shims/stream-frames.ts:27`, `client-web/bootstrap.ts:346`, `:349`, `client-web/shims/stream-reconnect.ts:46`, `client-desktop/shims/update-loop.ts:59`, `server/src/http-server.ts:522`, `:553-556`, `:667`, `server/src/web-bundle.ts:539`, `server/src/user-cache.ts:190`, `server/src/http-auth.ts:120`, `server/src/public-api.ts:174-175`, `server/src/session.ts:234`, `:237`. A dropped promise gets `await` where the caller can wait, otherwise `void` and a `.catch` that logs ([01 §7](../01-problems.md)). A promise in a boolean position is a real bug; fix it, and add a test that would have caught it.
- If the fixes in `server/src/**` exceed about 400 lines, split: client and scripts first (PATCH), server second (MINOR).

**Tests:** a unit test for each `no-misused-promises` fix that changes behaviour (a promise used as a condition is always truthy), beside the module's existing test (`server/test/http-auth.test.ts`, `user-cache.test.ts`, `web-bundle.test.ts`, `http-server.test.ts`).

**Docs:** none beyond the config comments. `docs/development.md` "Test and check" is unchanged (`pnpm run lint` already runs them).

**Release / rollout:** as derived: MINOR if any fix touches `server/src/**`, else PATCH. The fixes change error handling only; rollback is redeploying the previous image.

**Done when**

- [ ] Standard checks; `pnpm run lint` passes with the new block.
- [ ] `oxlint --disable-nested-config -A all -D correctness server client-web client-desktop scripts` reports only the two disabled rules' files.

### P0T-05 Fork lint rules, part 2: suspicious, perf, cycles and boundaries

Spec: 0.7 (second half). Depends on: P0T-04.

**As built (9 December 2026), where it departs from the list below:** `typescript/no-unnecessary-type-conversion` is off, not fixed: without `strictNullChecks` a value typed string or boolean can still be null or undefined, so removing `String()` or `Boolean()` would change behaviour. Test files (`server/test/**`) turn off `eslint/no-await-in-loop` and `unicorn/consistent-function-scoping` wholesale: tests step through cases in order on shared state, and keep each helper beside the cases that use it. In source, each sequential await carries a disable comment with its reason, and the functions were moved to module scope.

**Changes**

- `oxlint.config.mts`, the fork-paths override from P0T-04:
  - `categories: { correctness: 'error', suspicious: 'error', perf: 'error' }`.
  - Turned off with a reason each, after reading the findings: `typescript/no-unsafe-type-assertion` (91; the project is not strict), `eslint/no-underscore-dangle` (20; Node and VRChat field names). Kept and fixed: `unicorn/consistent-function-scoping` (55), `unicorn/no-array-sort` (19), `typescript/no-unnecessary-type-conversion` (17), `oxc/no-map-spread` (4). `eslint/no-await-in-loop` (38): kept as `error`; a loop that must be sequential (a database migration, a rate-limited request) gets an `// oxlint-disable-next-line eslint/no-await-in-loop -- <reason>` line.
  - `import/no-cycle: 'error'`.
  - `no-restricted-imports` with the static rules of [08 §2](../08-structure-and-tooling.md) that do not need a path allow-list: in `client-web/**` and `client-desktop/**`, any import matching `**/server/**` is an error except `server/src/rpc-codec.ts` (the two known importers, `client-web/shims/rpc-client.ts:12` and `client-desktop/shims/agent-rpc.ts:28`, until 2.1 moves the codec); in `shared/**`, `vrcx/**` and `server/**` are errors. The `node:sqlite` and `vrcx/src/**` allow-lists need per-file exceptions and are dependency-cruiser's (P0T-07).
- Fixes from `pnpm run lint`.

**Tests:** existing tests must still pass. A fix that changes behaviour (a sort without a comparator on numbers, `typescript/require-array-sort-compare` at `scripts/vrcx-patches.mts:179`, `:184`) gets a test.

**Docs:** none.

**Release / rollout:** as derived (see P0T-04).

**Done when**

- [ ] Standard checks.
- [ ] A scratch commit adding `import '../../server/src/db.ts'` to a `client-web` shim fails `pnpm run lint` (noted in the PR, not committed).

### P0T-06 Workflow checks: actionlint and zizmor

Spec: 0.10 (workflow half). Depends on: nothing.

**Status: deferred by the owner on 9 December 2026**, with P0T-07: no new tool for now. Until it is taken up, nothing checks the workflows: the `template-injection` fixes below are not made, the workflows added since (P0T-03's `dependency-review.yaml` and `audit.yaml`, P0T-10's `integration`, P2-13's soak workflow) are reviewed by hand for `${{ … }}` in `run:` blocks and for actions not pinned by commit, and the git hook gets no entries.

**Changes**

- `.github/workflows/workflow-lint.yaml` (new): on `pull_request` and `push` to `main` with `paths: ['.github/**']`, plus `workflow_dispatch`. Two jobs, both blocking ([08 §5](../08-structure-and-tooling.md) row "Workflows" is not marked report-only):
  - `actionlint`: downloads the pinned actionlint release binary with its checksum checked (no new action dependency), runs `actionlint -color`.
  - `zizmor`: `pipx run zizmor==<pinned> --min-severity=medium .github/workflows .github/actions` (Python is on the runner; nothing is installed into the repository).
- Fixes to the existing workflows that the two report, in the same PR. Expect `template-injection` findings in `run:` blocks that interpolate `${{ … }}` directly (for example `desktop-release.yaml:154-157`, `:176-182`, which put `secrets.WIN_CSC_LINK` and matrix values into the script; `client-desktop.yaml:138-141`; `ci.yaml:146`): move each to an `env:` entry.
- `scripts/git-hooks.mts`, `CHECKS` (`:44-91`): two entries, `actionlint` and `zizmor`, run when a staged file is under `.github/` and the command is on `PATH` (`hasCommand`, `:125-127`), like the C# check.

**Tests:** none; the workflow is its own test.

**Docs:** `docs/development.md` "Test and check": the two commands, marked optional locally (neither is installed on the owner's machine, and installing them needs the owner's agreement).

**Release / rollout:** none (`.github/**` and `scripts/**` are ignored after P0T-01).

**Done when**

- [ ] Standard checks.
- [ ] `workflow-lint.yaml` green on this PR, with every existing workflow checked.

### P0T-07 knip and dependency-cruiser, report-only; sync commits run the server checks

Spec: 0.10 (rest). Depends on: P0T-05 (the boundary rules split between the two tools), P0T-D1 for the release kind.

**Status: deferred by the owner on 9 December 2026**, with P0T-06: no new tool for now. The git-hook change below goes with it, though it needs no new tool and can be split out. Until it is taken up, the later pull requests that lean on it do this instead:

- **P0T-05's boundaries.** oxlint's `no-restricted-imports` enforces the two static rules: client code imports no server code except `server/src/rpc-codec.ts`, and `shared/**` imports neither `vrcx/` nor `server/`. The `node:sqlite` and `vrcx/src/**` importer allow-lists and the `shared/protocol` "only `zod`" rule are not enforced; the reviewer checks them with `git grep`.
- **P0T-08.** Nothing reports a facade module with no importer; the first caller's pull request adds the re-export module as planned.
- **P1-01.** There is no allow-list to shrink. The pull request checks by `git grep "node:sqlite"` and `git grep "vrcx/src/"` under `server/src` that only the expected modules import them, and says so in its description.
- **P2-01 and P2-04.** The `shared/**` rule in oxlint already refuses imports from `vrcx/` and `server/`; P2-01 adds a `no-restricted-imports` override for `shared/protocol/**` that allows only `zod/v4`, in place of the dependency-cruiser rule.
- **P2-05 and P3-12.** "Nothing imports them any more" and "no export left from the deleted modules" are checked with `git grep` and `pnpm run typecheck` instead of knip.
- **P5-03.** Cannot make the two tools blocking until this pull request lands; it stays open, and phase 5's acceptance item for it with it.

**Changes**

- Root `package.json`: `devDependencies` gains `knip` and `dependency-cruiser` (both at a version older than the 14-day `minimumReleaseAge`, `pnpm-workspace.yaml`); `scripts` gains `"deps:check": "depcruise --config .dependency-cruiser.cjs server client-web client-desktop scripts"` and `"knip": "knip --no-exit-code"`. `pnpm-lock.yaml` updated.
- `.dependency-cruiser.cjs` (new). Rules from [08 §2](../08-structure-and-tooling.md), each `severity: 'error'` but run report-only (below):
  - `shared-protocol-imports-only-zod`: from `^shared/protocol/` to anything but `zod`.
  - `clients-not-into-server`: from `^client-(web|desktop)/` to `^server/`, except `server/src/rpc-codec\.ts$` (allowed until 2.1, comment says so).
  - `only-db-imports-node-sqlite`: to `node:sqlite` from anything outside `^server/src/db/` and `^server/test/` (tests and the harness are exempt, [08 §2](../08-structure-and-tooling.md)), with today's one importer in `server/src` listed as allowed: `server/src/shims/sqlite.ts` (`:23`). `lock.ts`, `seen-avatars.ts` and `shims/sqlite-pacer.ts` name `node:sqlite` only in comments (§5, item 16). Phase 1 (1.1, P1-01 of the phase 1 plan) moves the shim into `db/` and empties the list.
  - `only-allowed-importers-of-upstream`: to `^vrcx/src/` from anything outside `server/src/upstream/`, `server/src/host/`, `server/src/db/`, `client-web/`, `client-desktop/`, with today's 16 server modules that import it statically as allowed (`app.ts`, `cli.ts`, `db.ts`, `discord-ids.ts`, `entity-cache-backfill.ts`, `entity-cache.ts`, `json-cache-writer.ts`, `rpc-db-policy.ts`, `seen-avatars.ts`, `session.ts`, `update-release.ts`, `user-cache.ts`, `shims/activity-worker-runner.ts`, `shims/base-ui.ts`, `shims/i18n.ts`, `shims/localization.ts`). The comment names `shims/quick-search-worker.ts` as the 17th, which loads upstream through a `data:` URL that no import checker sees ([08 §2](../08-structure-and-tooling.md)). The list only shrinks.
  - `no-cycles` in fork paths.
  - `tsConfig: { fileName: 'tsconfig.json' }`, `doNotFollow: node_modules`, `exclude: '^vrcx/(?!src/)'`.
- `knip.json` (new): workspaces `.` and `server`; `entry` lists `server/src/cli.ts`, `server/register-hooks.mts`, `server/hooks.mts`, `server/scripts/*.ts`, `scripts/*.{ts,mts}`, `client-web/bootstrap.ts`, `client-web/index.html`, every alias target of `server/aliases.ts`, `client-web/aliases.ts` and `client-desktop/aliases.ts` (the shims reached only through string paths, [08 §5](../08-structure-and-tooling.md) row "Dead code"), and the test globs; `ignore`: `vrcx/**`, `overlay/**`.
- `.github/workflows/fork-format.yaml`: a new job `boundaries` ("Boundaries and dead code (report-only)") running `pnpm run deps:check` and `pnpm run knip` with `continue-on-error: true`, output in the job summary. 5.4 makes it blocking.
- `scripts/git-hooks.mts`:
  - The type-check trigger (`:70-71`) also fires for `f === 'vrcx'` and `/^(patches|overlay)\//`.
  - The server-tests trigger (`:99`) likewise.
  - Header comment: a sync commit is what the contract tests guard ([08 §7.3](../08-structure-and-tooling.md)).
  - The report-only tools are not in `CHECKS` until they block.

**Tests:** `server/test/git-hooks.test.ts` (new, small): exports the `when` predicates (`CHECKS` and `PUSH_ONLY` are module constants today; export them) and asserts that `['vrcx']`, `['patches/x.patch']` and `['overlay/src/a.js']` select the type check and the server tests.

**Docs**

- AGENTS.md §1 "Repository layout": rows for `.dependency-cruiser.cjs` and `knip.json` (ours; report-only until 5.4).
- `docs/development.md` "Git hooks" (`:83-85`): sync commits now run the type check and the server tests on push.

**Release / rollout:** depends on P0T-D1: with today's planner, root `package.json` and `pnpm-lock.yaml` make this a MINOR with no runtime change. Rollback: revert.

**Done when**

- [ ] Standard checks.
- [ ] `pnpm run deps:check` and `pnpm run knip` run locally; their reports are attached to the PR (counts by rule).
- [ ] The `boundaries` job runs and does not fail the PR.

### P0T-08 Upstream facades and the facade check

Spec: 0.8. Depends on: nothing. P0T-01 for "no release".

**Changes**

- `server/src/upstream/` (new folder), one `.d.ts` per upstream module, each function typed from its JSDoc and its use in the spec ([08 §3](../08-structure-and-tooling.md) table):
  - `game-log.d.ts`: `addGameLogEntry(gameLog, location): Promise<void>` (`vrcx/src/coordinators/gameLogCoordinator.js:134`); `GameLogService.parseRawGameLog(dt, type, args)` (`vrcx/src/services/gameLog.js:4`, default export at `:133`).
  - `game.d.ts`: `runUpdateIsGameRunningFlow(isGameRunning, isSteamVRRunning)` (`gameCoordinator.js:75`); `location.d.ts`: `runLastLocationResetFlow(gameLogDate)` (`locationCoordinator.js:128`).
  - `user.d.ts`: `applyUser` (`userCoordinator.js:168`), `applyCurrentUser` (`:792`), `applyPublicProfile` (`:65`); `group.d.ts`: `applyGroup` (`groupCoordinator.js:53`), `handleGroupList` (`:1047`).
  - `favorites.d.ts`: `getLocalFriendFavorites` (`favoriteCoordinator.js:1133`), `getLocalWorldFavorites` (`:644`), `getLocalAvatarFavorites` (`:873`), `refreshFavorites` (`:357`).
  - `notification.d.ts`: `handleNotification`, `handleNotificationV2` (store actions, `stores/notification/index.js:197`, `:641`), marked `/** @contract existence-only */`; `handleGameLogNotification` (the fork's overlay module `src/stores/notification/gameLogNotifications.js`).
  - `settings.d.ts`: `setLocalFavoriteFriendsGroups`, `saveDiscordOption`, `setNextClearVRCXCacheCheck` (lines in [08 §3](../08-structure-and-tooling.md)), each existence-only unless its JSDoc types it.
  - Not in this PR: a runtime re-export module. Nothing calls these functions until phase 3 and 4, and a module with no importer is what knip reports (§5, item 7). The first caller adds `server/src/upstream/index.ts`, which imports from `vrcx/src` and re-exports under the facade types.
- `server/test/contract/upstream-facades.check.ts` (new): for each facade, `import { addGameLogEntry } from '@/coordinators/gameLogCoordinator.js'` and `const _addGameLogEntry: Facade.AddGameLogEntry = addGameLogEntry;`. Existence-only entries assign to `(...args: any[]) => unknown`. One sentinel: `// @ts-expect-error sentinel: fails if upstream types fall back to any` above an assignment of `addGameLogEntry` to `(gameLog: number) => string`.
- `tsconfig.upstream-contract.json` (new): `extends` nothing; `compilerOptions` from the root (`moduleResolution: bundler`, `noEmit`, `allowImportingTsExtensions`, `skipLibCheck`, `resolveJsonModule`), plus `allowJs: true`, `checkJs: false`, `baseUrl: '.'`, `paths: { '@/*': ['vrcx/src/*'] }`; `files: ['server/test/contract/upstream-facades.check.ts']`; `include: ['server/src/upstream/**/*.d.ts', 'vrcx/src/types/**/*.d.ts']`.
- Root `package.json` `scripts`: `"typecheck:upstream": "tsc -p tsconfig.upstream-contract.json"`.
- `.github/workflows/ci.yaml` job `typecheck` (`:47-59`): a second step `pnpm run typecheck:upstream`. `install-deps` already prepares `vrcx/`.
- `scripts/git-hooks.mts` `CHECKS`: "facade check (tsc)" when `vrcx`, `patches/`, `overlay/` or `server/src/upstream/` changes.
- Root `tsconfig.json`: `exclude` gains `server/test/contract/*.check.ts`, which only the contract project can type.

**Tests**

- `server/test/contract/upstream-functions.test.ts` (new, in the server suite): imports each listed function from upstream (through Vitest's alias plugin) and asserts `typeof fn === 'function'`; it reads the facade files and fails if a declared name was not checked, or if it found none (fail closed). No `Function.length`.
- The check itself: proven to fail by a scratch commit that changes `addGameLogEntry`'s facade `location` parameter to `number` (noted in the PR).

**Docs**

- AGENTS.md §1 "Repository layout": rows for `server/src/upstream/` and `tsconfig.upstream-contract.json`.
- AGENTS.md §6.3: `pnpm run typecheck:upstream` added to the verify list.
- `docs/development.md` "Test and check": the same line.

**Release / rollout:** none after P0T-01 (`.d.ts` and `tsconfig*.json` ignored), except the root `package.json` script line (P0T-D1). Rollback: revert.

**Done when**

- [ ] Standard checks.
- [ ] `pnpm run typecheck:upstream` passes, and fails when the sentinel's `@ts-expect-error` is removed.

### P0T-09 Server harness: fake VRChat, launcher and scripted client

Spec: 0.11a (first half). Depends on: nothing.

**Changes** (all new, under `server/test/harness/`)

- `fake-vrchat.ts`: `startFakeVRChat(script?)` returns `{ origin, apiBase, wsBase, requests, setRoute, pushFrame, close }`. A `node:http` server and a `ws` server on port 0 (the `ws` package is already a server dependency, `server/package.json`). Routes are keyed by method and path; unknown routes answer 404 with a JSON body and are logged. A default account script for login: `GET /api/1/config`, `GET /api/1/auth/user` with Basic auth (sets the `auth` cookie), `GET /api/1/auth` (pipeline token), and the empty lists upstream asks for at login (friends, favourites, notifications, groups). The default list is built by running `serve` against the fake and adding each 404 the log shows, so login is clean. `requests` records method, path, query, headers and body of every request.
- `launcher.ts`:
  - `makeScratchDir()` and `assertScratch(env, dir)`: sets `VRCX_DATABASE` and `VRCX_DATA_DIR` inside a fresh temporary directory, and refuses to start unless both resolve (`fs.realpathSync`, `path.relative`) inside it ([09 §1](../09-tests.md)).
  - Blocks every other network path: `VRCX_WEB_BUNDLE_UPDATE=0` (the boot check at `server/src/cli.ts:802` otherwise calls GitHub; `isWebBundleAutoUpdateEnabled`, `server/src/web-bundle.ts:76-77`), `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY=http://127.0.0.1:9` and `NO_PROXY=127.0.0.1,localhost`, so only the fake is reachable.
  - `VRCX_SERVER_TOTP_SECRET` set to a generated secret (`generateTotpSecret`, `server/src/totp.ts:70`), `VRCX_SERVER_PORT` from a free port, `VRCX_LOG_LEVEL=warn`.
  - `prepareTemplateDatabase(fake)`: once per test run, `migrate --create`, then `login --username=… --endpoint=<fake>/api/1 --websocket=<fake ws>` with `VRCHAT_PASSWORD` (`server/src/cli.ts:126-128`, `:247`), so `savedCredentials` and the cookie jar point at the fake. Each server copies the template.
  - `startServer({ template, env })`: spawns `node --disable-warning=ExperimentalWarning --import ./server/register-hooks.mts server/src/cli.ts serve`, resolves on the `Serving on` line (`server/src/cli.ts:798`) with a 150 s limit, returns `{ origin, kill(signal), stop(), logs }`. `stop()` sends `SIGTERM`; on Windows, where a child gets no `SIGTERM`, it kills it (the crash scenarios need that anyway).
- `scripted-client.ts`: about a hundred lines. `connect(server)` logs in with a TOTP code (`generateTotpCode`, `totp.ts:96`) on `POST /api/web/login` and keeps the cookie; every request and socket upgrade it makes carries `Origin: <server origin>` and `Sec-Fetch-Site: same-origin`, as a browser sends them from a same-origin page, because the server refuses a cookie request or upgrade with neither (P0S-09, [13 §4.7](../13-access-control.md)). The headers are fixed: S37's foreign-origin and header-less requests are built in their own scenario file, not through the scripted client, so a default never masks a refusal; `rpc(target, method, args, { dropReply })` posts to `/api/rpc` with `rpc-codec` encoding; `stream()` opens `/api/stream` with the cookie and buffers frames; `waitFor(predicate, ms)`. `resume()` and the phase-2 messages throw `not implemented until phase 2`, so a scenario that needs them fails, which is what an expected failure wants.
- `index.ts`: re-exports for scenario files.

**Tests** (in the ordinary server suite, fast, no `serve`)

- `server/test/harness/fake-vrchat.test.ts`: routes, 404 logging, Basic-auth login sets a cookie, `pushFrame` reaches a `ws` client.
- `server/test/harness/scripted-client.test.ts` (new): against a stub `node:http` server, `rpc` and `stream` send the cookie, `Origin` equal to the server's origin and `Sec-Fetch-Site: same-origin`.
- `server/test/harness/launcher.test.ts`: `assertScratch` refuses a `VRCX_DATABASE` outside the scratch directory, one reached through `..`, and a symlink pointing out of it; refuses when `VRCX_DATA_DIR` is unset.

**Docs**

- AGENTS.md §1 "Repository layout": a row for `server/test/harness/` (ours; fake VRChat, launcher, scripted client and device, headless client; never opens a real database).
- `server/test/harness/README.md` (new, short): how to start a server in a test, and the network guard.

**Release / rollout:** none (`server/test/**` is ignored).

**Done when**

- [ ] Standard checks.
- [ ] A local run of `startServer` against the fake reaches `Serving on` and its `requests` log shows the login and pipeline handshake with no request off loopback.

### P0T-10 The integration workflow and the scenario runner

Spec: 0.11a (second half). Depends on: P0T-09.

**Changes**

- `server/vitest.integration.config.ts` (new): the same `define` and alias plugin as `server/vitest.config.ts`; `include: ['server/test/**/*.integration.test.ts']`; `testTimeout: 300_000`, `hookTimeout: 300_000`; `pool: 'forks'`, `fileParallelism: false` within a shard.
- `server/vitest.config.ts`: `test.exclude` gains `'server/test/**/*.integration.test.ts'` beside Vitest's defaults, so the 10-minute "Server tests" job (`.github/workflows/server-docker.yaml:47`) never starts `serve`.
- `server/test/scenarios/status.ts` (new): one row per scenario id S1 to S44 except S28: `{ phase: 0 | 1 | 2 | 3 | '4A' | '4B', state: 'passing' | 'expected-failure', largeDatabase?: true }`. The phase column is [09 §2](../09-tests.md)'s. Each phase's acceptance PR flips its rows to `passing`.
- `server/test/scenarios/scenario.ts` (new): `scenario(id, title, body)` registers a Vitest test. It reads the row: `expected-failure` uses `test.fails`; and the run set from `VRCX_SCENARIO_RUN`:
  - `pr` (default): rows `passing` without `largeDatabase`;
  - `nightly`: rows `expected-failure`, and rows with `largeDatabase` (S13, S27, S30);
  - `all`: both.
    The others are `test.skip`, so the report still lists them. [09 §2.3](../09-tests.md) is the rule.
- `server/test/scenarios/database.integration.test.ts` (new): S13 only, as the first real scenario (`passing`, `largeDatabase`): it needs P0T-17's generator, so until then it issues 2,000 statements against the template database and checks the longest event-loop block from the server's own `perf_hooks` histogram, exposed by a test-only flag: the launcher passes `--import server/test/harness/loop-monitor.mts`, a new preload that writes the longest block to stderr on exit. This keeps `server/src` untouched.
- `.github/workflows/integration.yaml` (new):
  - `on`: `pull_request` and `push` to `main` with `paths` for `server/**`, `shared/**`, `client-web/**`, `client-desktop/**`, `scripts/**`, `vrcx`, `patches/**`, `overlay/**`, `tests/**` and the workflow itself; `schedule` nightly (02:30 UTC); `workflow_dispatch` with an input `run: pr | nightly | all`.
  - Job `scenarios`: matrix `shard: [1, 2, 3]`, `timeout-minutes: 30` per shard ([08 §5](../08-structure-and-tooling.md)); checkout, pnpm, Node 24, `./.github/actions/install-deps`; `pnpm exec vitest run --config server/vitest.integration.config.ts --shard=${{ matrix.shard }}/3 --reporter=default --reporter=junit --outputFile.junit=scenarios-${{ matrix.shard }}.xml`; uploads the JUnit file. `VRCX_SCENARIO_RUN` is `nightly` on `schedule`, the input on `workflow_dispatch`, `all` when the PR has the label `scenarios:all` (each phase's acceptance PR), else `pr`.
  - Job `report`: needs `scenarios`, `if: always()`, writes a job summary table with each scenario's state (passed, expected failure, skipped) from the JUnit files.
- Root `package.json` `scripts`: `"test:integration": "pnpm run vrcx:stale && vitest run --config server/vitest.integration.config.ts"`.

**Tests**

- `server/test/scenarios/status.test.ts` (new, ordinary suite): every id S1 to S44 except S28 has exactly one row; each row's phase matches [09 §2](../09-tests.md)'s acceptance table (copied as a constant with a link); the file fails if it finds no rows.

**Docs**

- `docs/development.md` "Test and check": `pnpm run test:integration` (about 30 s to boot a server locally; `VRCX_SCENARIO_RUN=all` for everything).
- AGENTS.md §6.3: `pnpm run test:integration` in the verify list.

**Release / rollout:** none after P0T-01, except the root `package.json` script (P0T-D1). The workflow is not a required check until the owner makes it one (§4, P0T-D2).

**Done when**

- [ ] Standard checks.
- [ ] `integration.yaml` runs on this PR inside 30 minutes per shard; the summary lists S13 as skipped in `pr` and run in a `workflow_dispatch` with `nightly`.

### P0T-11 SP5: one copy of each shared package, in a developer install and in the image

Spec: 0.9 (SP5, narrowed). Depends on: P0T-09 (launcher), P0T-03 (records folder).

Question: do the server and upstream's code get one copy of `vue`, `pinia` and every other shared package, in a developer install and in the built image? Pass: the built image boots, and the record finds one copy of `vue` and `pinia` in both ([09 §6](../09-tests.md), SP5). If it fails: a lockfile comparison step in the image build ([08 §7.1](../08-structure-and-tooling.md)).

**Changes**

- `server/test/harness/module-recorder.mts` (new): a preload that calls `module.registerHooks` (synchronous hooks, Node 24) with a `resolve` hook that records `{ specifier, parentURL, url }` and passes through; on `exit` and on `SIGTERM` it writes the records as JSON to `VRCX_MODULE_RECORD`. It must be loaded before `server/register-hooks.mts`, so it also sees the alias hook's answers.
- `server/test/harness/one-copy.ts` (new): `packageCopies(records)` maps each recorded `node_modules/<name>` (scoped names too) to the set of directories it was loaded from, following `fs.realpathSync` so pnpm's links count once; `assertOneCopy(records, ['vue', 'pinia', '@vue/runtime-core', 'vue-router', 'vue-i18n', '@tanstack/vue-query'])`.
- `server/test/one-copy.integration.test.ts` (new): starts `serve` through the launcher with `NODE_OPTIONS=--import=./server/test/harness/module-recorder.mts`, stops it, and asserts one copy. It runs in the `pr` set of P0T-10.
- `.github/workflows/server-docker.yaml`, the "Smoke-test the web client" step (`:225-`): before stopping the container, a second container run with `-e NODE_OPTIONS=--import=./server/test/harness/module-recorder.mts -e VRCX_MODULE_RECORD=/data/modules.json` on the smoke volume, stopped with `docker stop`; then `docker run --rm -v vrcx-smoke-data:/data --entrypoint node <image> server/test/harness/one-copy.ts /data/modules.json`, which exits non-zero on a second copy. `server/test/` is in the image today (`.dockerignore` excludes the root `tests/` only); the step checks it is.
- `docs/decisions/0009-sp5-one-copy-of-shared-packages.md` (new): question, method, the measured copies in both installs, outcome; if it failed, the lockfile comparison step added to `server/Dockerfile` in this PR.

**Tests:** `server/test/harness/one-copy.test.ts`: two paths for one package through a symlink count as one; two real directories count as two; an empty record fails.

**Docs:** the decision record; [08 §7.1](../08-structure-and-tooling.md)'s "Not verified here" is answered there.

**Release / rollout:** none (tests and `.github/**`). If it fails and `server/Dockerfile` changes, MINOR.

**Done when**

- [ ] Standard checks; `pnpm run test:integration -- one-copy` passes.
- [ ] The image job's one-copy step passes on this PR.
- [ ] The decision record states pass or fail with the figures.

### P0T-12 Headless client harness

Spec: 0.11b. Depends on: P0T-09, P0T-10.

**Changes**

- `server/hooks.mts`:
  - New `export async function initialize(data)`: `data.aliasModule` (a file URL string) is imported, and its `aliases`, `packageAliases`, `resolveExtensions`, `resolveIndexFiles` replace the defaults; `aliasMap` and `packageAliasMap` (`:22-28`) become `let`, built in a `buildMaps()` helper.
  - The static `import … from './aliases.ts'` (`:17`) stays as the default when no data is given, so a caller that registers without data keeps today's behaviour.
  - Header comment (`:1-12`): the alias set comes from the registration data.
- `server/register-hooks.mts`: `register('./hooks.mts', import.meta.url, { data: { aliasModule: new URL('./aliases.ts', import.meta.url).href } })`. Behaviour unchanged.
- `server/test/harness/client-aliases.ts` (new): `aliases` = `server/aliases.ts`'s map minus `vrcx/src/stores/modal.js`, `vrcx/src/shared/utils/appActions.js` and `vrcx/src/shared/utils/clock.js` (the last is server semantics, §5 item 4), plus `client-web/aliases.ts`'s `clientWebAliases`, plus recording stubs for `modal.js` and `appActions.js`; `packageAliases` = the server's minus `vue-sonner` and `noty`, plus recording stubs for both. The header comment says it is the fourth alias map, kept in step at each sync ([10 §6.2](../10-delivery-plan.md)).
- `server/test/harness/headless-client/stubs/{modal,app-actions,toast,noty}.ts` (new): each exports what the real module exports (the boot test proves it) and records each dialog, toast and alert into `recorder.ts`'s list.
- `server/test/harness/headless-client/register.mts` (new): sets `globalThis.WEB = true`, `LINUX = false` (or `LINUX = true`, `WEB = false` when `VRCX_HEADLESS_CLIENT=desktop`), `WINDOWS = false`, then installs only the browser polyfills a page would have, from `server/src/globals.ts`'s exports (`installCloseEventPolyfill`, `installMatchMediaPolyfill`, `installSpeechSynthesisPolyfill`, `installDocumentPolyfill`, `installHistoryPolyfill`, `installNarrowWindowPolyfill`, `installUnhandledRejectionReporting`), not `installGlobals()`, whose `AppApi` and agent proxies are the server's; then registers `server/hooks.mts` with `client-aliases.ts`.
- `server/test/harness/headless-client/main.ts` (new): reads the server origin and a session cookie from the parent; installs a `fetch` wrapper that resolves relative URLs against the origin and sends the cookie (`client-web/shims/rpc-client.ts` posts to `/api/rpc` with `credentials: 'same-origin'`), and a `WebSocket` subclass built on `ws` that adds the cookie header; sets `location` to the server origin. Both wrappers also send what a browser sends from that page on a same-origin request: `Sec-Fetch-Site: same-origin`, and `Origin` equal to `location.origin` (on every `fetch` that is not a `GET` or `HEAD`, and on every upgrade). Without them the server refuses every cookie RPC and the socket upgrade (P0S-09, [13 §4.7](../13-access-control.md)); `Sec-Fetch-Site` decides when present, `Origin` is the fallback, so both are sent, as a browser on HTTPS or `localhost` does. A caller cannot override them: foreign-origin cases stay in S37's own scenario file; calls `installWebGlobals()` (`client-web/shims/install-globals.ts:28`); sets `AppDebug.websocketDomain` as `client-web/bootstrap.ts` does; calls `mountHeadlessApp()` (`server/src/app.ts:113`) and `stores.auth.autoLoginAfterMounted()`. It answers the parent over IPC: `getState(path)`, `getRecords()`, `callAction(store, action, args)`.
- The desktop variant (`VRCX_HEADLESS_CLIENT=desktop`) gets a fake preload, `server/test/harness/headless-client/fake-preload.ts`, with `vrcxDesktopAgent.mode = 'headless'` (`client-desktop/shims/mode.ts:14`) and the IPC entries `client-desktop/shims/install-globals.ts` calls. In this PR it only has to boot; phase 2 (transport) and 4.4 (reader) give it behaviour.
- `server/test/harness/headless-client/index.ts` (new): `startHeadlessClient(server, { kind: 'web' | 'desktop' })` forks `main.ts` with `--import register.mts`.

**Tests**

- `server/test/headless-client-boot.integration.test.ts` (new, `pr` set): starts a server and a web headless client and a desktop one; each loads with no missing module or export and reaches `watchState.isLoggedIn`; `getRecords()` works. Run against a server with 0.4's origin check (on `main` since bb37df5c), so a missing `Origin` or `Sec-Fetch-Site` fails the boot: an RPC and the `/api/stream` upgrade of each client succeed, and the server logs no origin refusal. This is the "Headless client boot" contract test of [09 §3](../09-tests.md).
- `server/test/hooks.test.ts` (new, ordinary suite): `initialize({ aliasModule })` with a fixture map aliases a fixture file; with no data the server map applies.

**Docs**

- AGENTS.md §3.1: the hook takes its alias set from registration data; the server registers `server/aliases.ts`.
- AGENTS.md §4 "Alias map": one sentence naming `server/test/harness/client-aliases.ts` as the harness's set, and §6.2's checklist item "Aliased module gained exports" names it.

**Release / rollout:** MINOR (`server/hooks.mts` and `server/register-hooks.mts` are loaded by the image). No behaviour change; rollback is redeploying the previous image. The image's smoke test (`server-docker.yaml:205-`) proves the server still boots.

**Done when**

- [ ] Standard checks; `pnpm run test:integration -- headless-client-boot` passes.
- [ ] `pnpm run server -- info` and a local `serve` boot unchanged.

### P0T-13 LogWatcher .NET test, log fixtures and their anonymiser

Spec: 0.11c (device part 1). Depends on: nothing.

**Changes**

- `scripts/anonymise-vrchat-log.mts` (new): reads a VRChat `output_log_*.txt` and writes an anonymised copy. Every `usr_` id becomes a stable fake (`usr_00000000-0000-4000-8000-` plus 12 hex digits from an HMAC of the id with a per-run key that is not saved); display names become `Player NNN` by the same map; world and avatar names become `World NNN`/`Avatar NNN` unless listed in `--keep-names=<file>` (the owner's own); `wrld_`, `avtr_`, `grp_`, `file_` ids are mapped like users; URLs keep their host and lose their path and query. It never reads from or writes to the repository unless told.
- `scripts/check-fixtures.mts` (new): fails if any file under `tests/fixtures/` contains a `usr_` id outside the fake prefix, or a display name not of the fake form in a join/leave line. Added to `scripts/git-hooks.mts` `CHECKS` (when `tests/fixtures/` changes) and to `ci.yaml` as a step of the `format_js` job (cheap).
- `tests/fixtures/vrchat-logs/` (new): three anonymised recorded logs from the owner, each a whole play: world hops, videos, a game exit (`vrc-quit`), and a crash (a file with no `vrc-quit`). The owner records and anonymises them; the PR author never handles raw logs.
- `tests/dotnet/Shared/ProgramStub.cs` (new): `namespace VRCX { static class Program { public static StubAppApi AppApiInstance { get; } = new(); } class StubAppApi { public string LogDirectory; public string GetVRChatAppDataLocation() => LogDirectory; } }`, enough for `LogWatcher.Init()` (`vrcx/Dotnet/LogWatcher.cs:47-59`, the one reference outside the file at `:49`).
- `tests/dotnet/VRCX.Tests/VRCX.Tests.csproj`: links `..\..\..\vrcx\Dotnet\LogWatcher.cs` and `..\Shared\ProgramStub.cs`; `<DefineConstants>LINUX</DefineConstants>`, as `vrcx/Dotnet/VRCX-Electron.csproj:36` does, so the CefSharp branches (`LogWatcher.cs:12-14`, `:294-299`) drop out (no other linked file has an `#if LINUX`); copies `..\..\fixtures\vrchat-logs\**` to the output.
- `tests/dotnet/VRCX.Tests/LogWatcherTests.cs` (new), on a fresh `new LogWatcher()` per test with a temporary log directory:
  - `EmitsTheRecordedLines`: a fixture copied in, `SetDateTill` at its start, `Get()` drained; the lines equal a golden file `tests/fixtures/vrchat-logs/<name>.expected.json` (generated once by the same test with `UPDATE_GOLDEN=1`).
  - `LiveLinesGoToTheQueueAfterTheFirstPass`: appending lines after the first pass shows them in both `GetLogLines()` and `Get()` ([06 §3](../06-device-channel.md), "GetLogLines()" row).
  - `ResetReplaysFromSetDateTill`: `SetDateTill(t)`, `Reset()`, wait two loop periods, `Get()`: exactly the lines after `t`.
  - `FileChangeIsFollowed`: a second log file created mid-test is read from its start.
  - `ResetAndGetDoNotRaceUpdate`: calls `Reset()` and `Get()` in a tight loop on two threads for ten seconds while the watcher thread runs; fails if an exception escapes or the watcher thread dies. If it fails, this PR adds the lock patch (below); if it passes, the timing assumption of [06 §3](../06-device-channel.md) stands and the result is noted in the PR.
- Only if `ResetAndGetDoNotRaceUpdate` fails: `patches/split-seams/logwatcher-update-lock.patch` (new, in `vrcx/` then `pnpm run vrcx:export`): a private `object m_UpdateLock` and `lock (m_UpdateLock) { Update(); }` at the two call sites (`ThreadLoop`, `:83-97`, and `Get()`, `:1467-1469`), so upstream's own lines inside `Update()` are not re-indented (AGENTS.md §2, invariant 7). Message: the desktop reader calls `Reset()` then `Get()` and a concurrent pass corrupts `m_LogContextMap` or ends the watcher thread; it cannot be an overlay because `LogWatcher` is upstream's class. Listed in [10 §6.1](../10-delivery-plan.md) as possible.
- `tests/dotnet/LogDump/LogDump.csproj` and `Program.cs` (new): a console tool linking the same two files. `dotnet run --project tests/dotnet/LogDump -- <logDir> <sinceIso> <out.jsonl>` runs `LogWatcher` over a directory and writes every `Get()` item as one JSON array per line. P0T-14 uses it; it is also how the scripted device (P0T-17) gets its input from a fixture.

**Tests:** as above. `dotnet test tests/dotnet/VRCX.Tests` runs in `ci.yaml`'s `build_dotnet_electron` matrix (`:150-152`) on Linux and Windows.

**Docs**

- AGENTS.md §1 "Repository layout": a row for `tests/fixtures/` (anonymised recordings; `scripts/check-fixtures.mts` guards them; never real ids or names).
- `tests/fixtures/vrchat-logs/README.md` (new): how the owner records and anonymises a log.
- `docs/development.md` "Test and check": `node scripts/check-fixtures.mts`.

**Release / rollout:** none without the patch. With the lock patch: PATCH (`Dotnet/**` is client-only), desktop only.

**Done when**

- [ ] Standard checks; `dotnet test tests/dotnet/VRCX.Tests` passes on Linux and Windows in CI.
- [ ] `node scripts/check-fixtures.mts` passes, and fails on a scratch copy with a real-looking id.
- [ ] With the patch: `node scripts/dotnet-format.mts --check --touched` passes.

### P0T-14 SP4: offline replay of recorded game logs through the server

Spec: 0.13 (SP4). Depends on: P0T-09 (fake VRChat), P0T-13 (LogDump), P0T-03 (records folder). Must have a result before phase 1 starts.

Question: does upstream's `addGameLogEntry`, run on the server, produce the same game-log rows as the desktop wrote for the same lines? Method: replay recorded VRChat logs through the server-side store graph against a scratch copy of the owner's database and diff the game-log tables with the rows the desktop wrote. Pass: rows equal for recorded sessions with world changes, videos and a game exit; the extra "left" rows from closing past sessions ([06 §5.7](../06-device-channel.md)) are classified apart. If it fails: narrow the processed types, or take D12's fallback ([09 §6](../09-tests.md), SP4; [10 §8](../10-delivery-plan.md), D12). The answer is recorded in `docs/decisions/0010-sp4-server-game-log-replay.md`.

**Changes**

- `server/scripts/sp4-gamelog-replay.ts` (new). Run as `node --import ./server/register-hooks.mts server/scripts/sp4-gamelog-replay.ts --db=<copy of VRCX.sqlite3> --lines=<LogDump output> --user=<usr_ id> --out=<scratch dir>`:
  - Refuses `--db` if it equals `resolveDatabasePath().databasePath` (`server/src/paths.ts:54`), the live database, and refuses an `--out` inside the repository. Copies `--db` and its `-wal` into `--out` twice: `reference.sqlite3` and `replay.sqlite3`.
  - In `replay.sqlite3`, deletes the rows of `gamelog_location`, `gamelog_join_leave`, `gamelog_portal_spawn`, `gamelog_video_play`, `gamelog_resource_load`, `gamelog_event` and `gamelog_external` whose `created_at` lies inside the replayed span.
  - Starts the fake VRChat in-process (P0T-09), answering 404 to every user lookup, and sets `VRCX_DATABASE` to `replay.sqlite3` before importing the app; `mountHeadlessApp()`; `initUserTables(user)`; sets `stores.user.currentUser` to `{ id: user }` so self-joins are skipped as upstream does (`gameLogCoordinator.js:224`).
  - For each line, in order: `gameLogService.parseRawGameLog(dt, type, args)`; at each log file's first line `runUpdateIsGameRunningFlow(true, false)`; at `vrc-quit` and at a file's last line `runUpdateIsGameRunningFlow(false, false)`; then `addGameLogEntry(gameLog, location)`, where `location` follows a spike-local copy of upstream's rule (`processGameLogEvent` and `updateGameLog`, `gameLogCoordinator.js:505-519`, `:534-548`), commented as the seed of 4.2's rule. Device-only types ([06 §4](../06-device-channel.md)) are skipped. Then `flushPacedSQLite`.
  - Diffs each table by its natural key (`created_at`, `type`, `display_name`/`user_id`, `location`) and classifies each difference: `equal`; `missing` (in reference, not replayed); `extraLeftAtClose` (an `OnPlayerLeft` row at a session close time the replay chose: explained); `apiLocation` (a `gamelog_location` row in the reference with no matching log line: the second writer of [01 §2](../01-problems.md), not a replay difference); `fieldDiff` (same key, other columns differ, for example `time` or `groupName`); `extra` (unexplained).
  - Writes `report.json` (every difference) and `summary.md` (counts per table and class only) into `--out`.
- `docs/decisions/0010-sp4-server-game-log-replay.md` (new): the question, the method, which recorded sessions were used (by date range and counts, no names or ids), the counts from `summary.md`, an explanation for every `missing`, `fieldDiff` and `extra` class, and the outcome: pass, pass with narrowed types (named), or fail with D12's fallback.
- AGENTS.md §6.2: a checklist item "Re-run SP4 (`server/scripts/sp4-gamelog-replay.ts`) against the new pin when `gameLogCoordinator.js` or `src/services/database/gameLog.js` changed" ([10 §6.2](../10-delivery-plan.md), step 4).

**Tests:** `server/test/sp4-classify.test.ts` (new): the classifier on synthetic rows (each class once; an `OnPlayerLeft` at a close time is explained; a row with no log line is `apiLocation`).

**Docs:** the decision record; the AGENTS.md §6.2 item.

**Release / rollout:** none (`server/scripts/**`). The owner runs it on his own machine; the database copy and the report stay in a scratch directory and are deleted afterwards (AGENTS.md §6.3: the copy holds the VRChat session).

**Done when**

- [ ] Standard checks.
- [ ] The owner has run it on at least the three fixture sessions' real originals and one long period of real play; `summary.md` figures are in the record.
- [ ] Every difference class has an explanation, and the record states the outcome. If the outcome is D12's fallback, the owner has said so before phase 1 starts.

### P0T-15 SP8: can the device cursor be a position in the log file?

Spec: 0.16 (SP8). Depends on: P0T-13 (LogWatcher test), P0T-03.

Question: can the reader's cursor be a position per log file instead of a timestamp and line hashes? Pass: the .NET patch that exposes the position is small and includes the lock around `Update()`, and the LogWatcher test shows a replay from a position emits exactly the lines after it. If it fails: keep the timestamp-and-hash cursor with its limits ([06 §11](../06-device-channel.md); [09 §6](../09-tests.md), SP8). Recorded in `docs/decisions/0011-sp8-device-cursor.md`.

What the spike has to measure that the spec does not say: `logContext.Position` (`LogWatcher.cs:177-184`) is the stream's position after the `StreamReader` has filled its buffer, and it is stored only at end of file. It is not a per-line offset. A per-line position means counting the bytes of each line read (UTF-8 length plus `\n` or `\r\n`).

**Changes**

- In `vrcx/` on the spike branch: count bytes per line in `ParseLog` (`:171-`) and carry `(fileName, offsetAfterLine)` with each item. The item arrays are `[fileName, dt, type, ...args]` (`:394-400`) and `parseRawGameLog` reads `args` by position, so the offset cannot be appended to the array; the spike tries a parallel list returned by a new `GetWithPositions()` and a `SetPosition(fileName, offset)` start, and counts the changed lines with the lock of P0T-13.
- `tests/dotnet/VRCX.Tests/LogWatcherPositionTests.cs` (spike): replay from a recorded position emits exactly the lines after it, with multi-byte names, CRLF files, a truncated last line and a file rotation.
- If adopted (pass): the patch is kept as `patches/split-seams/logwatcher-line-positions.patch` (new; it includes the lock, which replaces P0T-13's lock patch if that was added), with an intent message (the device cursor needs an exact restart point that a timestamp cannot give across the repeated DST hour and a reset parse context, [06 §11](../06-device-channel.md)); the position tests are kept; [appendix B](../appendix-b-schemas.md) §2's `cursor` and §4's `device` row are changed in this PR to the position shape, and [06 §4](../06-device-channel.md) and §11 lose the limits it removes.
- If not adopted: the spike code is not merged. The PR holds only the record, with the line count and the failing cases.
- `docs/decisions/0011-sp8-device-cursor.md` (new): the question, the patch size (changed lines in `LogWatcher.cs`), the test results, the decision, and the cursor shape 4.1 builds.

**Tests:** as above, on Linux and Windows in `ci.yaml`'s .NET legs.

**Docs:** the record; the spec documents named above if adopted; [10 §6.1](../10-delivery-plan.md)'s two "possible" `LogWatcher.cs` rows become one certain row or none.

**Release / rollout:** if adopted, PATCH (`Dotnet/**`, desktop only); the new method is unused until 4.4. Otherwise none.

**Done when**

- [ ] Standard checks; `dotnet test tests/dotnet/VRCX.Tests` passes.
- [ ] If adopted: `node scripts/dotnet-format.mts --check --touched` passes and `vrcx:which Dotnet/LogWatcher.cs` lists the new patch.
- [ ] The record names the cursor shape, before 4.1 starts.

### P0T-16 SP6: does IndexedDB in the desktop renderer survive restarts and updates?

Spec: 0.16 (SP6). Depends on: P0T-03.

Question: does IndexedDB in the desktop renderer keep its data across restarts and updates of the client? Pass: events written before a restart and before an update are read back. If it fails: an append-only file written through the main process ([09 §6](../09-tests.md), SP6). Recorded in `docs/decisions/0012-sp6-outbox-store.md`.

**Method** (by hand, on Windows with the NSIS installer and on Linux with the AppImage, release builds):

1. The renderer is loaded from `file://` (`vrcx/src-electron/main.js:569`), and `userData` is set by the fork (`:148`). In the devtools console of a release build, a snippet (kept in the record) opens a database `sp6`, writes 1,000 numbered events in transactions with `{ durability: 'strict' }`, and calls `navigator.storage.persist()`; it records the result.
2. Read back after: a normal quit and start; a hard kill (Task Manager, `kill -9`) right after a write's `complete` event; an update from build N to N+1 through the fork updater; on Linux, the AppImage moved to another folder (its mount path changes every start); on Windows, a reinstall over the top.
3. Optional, in a VM: power off right after a write completes.

**Changes:** none to code. The PR adds only `docs/decisions/0012-sp6-outbox-store.md`: the builds and OS versions, each step's counts, the `persist()` result, the decision (IndexedDB, or the file fallback), and, for the fallback, the file's location under `userData`.

**Docs:** the record. If the fallback is chosen, [06 §3](../06-device-channel.md)'s outbox paragraph is changed in this PR to name it.

**Release / rollout:** none.

**Done when**

- [ ] Standard checks (`format:check` on the record).
- [ ] Every step run on both OSes, or a step marked impossible with the reason; the decision is taken before 4.1 and 4.4 start.

### P0T-17 Scripted device, fake LogWatcher and the large-database generator

Spec: 0.11c (device part 2, data). Depends on: P0T-09, P0T-13.

**Changes** (new, under `server/test/harness/`)

- `device-types.ts`: local TypeScript types for the device messages of [appendix B §2](../appendix-b-schemas.md) (`hello`, batch, `acked`, `wait`, `restart`). 2.1 replaces them with `shared/protocol`'s schemas; the header says so.
- `scripted-device.ts`: `createScriptedDevice({ server, lines, batchSize, streamId })` posts device events to the endpoints of [06 §2](../06-device-channel.md) with a bearer session (`POST /api/login`, `server/src/http-server.ts:839`), with control over batching, resends after a dropped reply, restarts (a new instance with the same `streamId` and a remembered outbox) and state events. Input lines come from P0T-13's `LogDump` output for a fixture. Until 4.1 the endpoints do not exist and every call fails, which the expected failures need.
- `fake-logwatcher.ts`: a scripted `LogWatcher` for 4.4's reader tests: `Get()`, `GetLogLines()`, `SetDateTill()`, `Reset()`, `GetNotificationLog()` from a list of items, with the behaviours [06 §3](../06-device-channel.md) names (a list that `Get()` drains, a queue `GetLogLines()` drains after the first pass, `Reset()` clearing both). The reader tests of [09 §2.2](../09-tests.md) are written with the reader in 4.4 (§5, item 5).
- `large-db.ts`: `generateLargeDatabase({ seed, path, friends = 3000, years = 4 })`: runs `migrate --create --user=<fake id>` into `path`, then fills friends, `friend_log_current`, feed tables and game-log tables with a seeded PRNG (`mulberry32`), in transactions of 10,000 rows, through `node:sqlite` directly (the harness is not under `server/src/`, so the `db/`-only rule does not apply; the file says so). Same seed, same bytes: the test hashes the result.
- `.github/workflows/integration.yaml`: an `actions/cache` step keyed on `hashFiles('server/test/harness/large-db.ts')` and the seed, holding the generated file for the nightly run.

**Tests**

- `server/test/harness/large-db.test.ts`: a small generation (50 friends, 30 days) twice with one seed gives the same SHA-256; another seed differs.
- `server/test/harness/fake-logwatcher.test.ts`: the list and queue rules above.

**Docs:** `server/test/harness/README.md`: the device harness and the generator.

**Release / rollout:** none.

**Done when**

- [ ] Standard checks.
- [ ] A full-size generation runs in under five minutes on a CI runner (time in the PR).

### P0T-18 Scenarios S1 to S44

Spec: 0.11c (scenarios). Depends on: P0T-10, P0T-12, P0T-17. Phase-0a's S36, S37 and S42 to S44 pass here only if their PRs have merged (§4).

**Changes**

- New scenario files, each a sequence of `scenario(id, title, body)` calls per [09 §2](../09-tests.md), grouped so one server serves a file where state allows ([09 §1](../09-tests.md)):
  - `server/test/scenarios/access-control.integration.test.ts`: S36, S37, S42, S43, S44 (phase 0). S37's restart part starts its own server. S42 covers all four routes of [13 §1.1](../13-access-control.md), `getAvatarHistory` included (decision 0a-R1): `initUserTables` with an id the server has not confirmed is a no-op that answers ok, with the id the server's own `auth/user` call returns it runs (0a-R2), and the RPC type checks refuse the bad arguments [09 §2](../09-tests.md) lists for `getAllUserStats`, `setFriendLogCurrentArray` and `getAvatarHistory`.
  - `server/test/scenarios/database.integration.test.ts` (from P0T-10): S13 moves to the large database; S27 added (phase 1, `largeDatabase`).
  - `server/test/scenarios/sync.integration.test.ts`: S11, S12, S19, S20, S21, S22, S29, S35 (phase 2). S12, S20 and S21 kill the server and start their own.
  - `server/test/scenarios/gate.integration.test.ts`: S1 to S6, S14, S15, S16, S34, S38, S39, S40, S41 (phase 3); they use two headless clients (P0T-12) and the fake's request log. S14 reads `server/src/rpc-caller.ts`'s record.
  - `server/test/scenarios/device.integration.test.ts`: S25, S26, S33 (4A) and S7 to S10, S17, S18, S23, S24, S30, S31, S32 (4B), with the scripted device (P0T-17); S30 also `largeDatabase`.
- Each body asserts what the "Passes when" column says, with generous limits ([09 §2](../09-tests.md): timing catches a stall, the thresholds are the benchmark job's). A step that needs a later phase's message or endpoint goes through the harness API that throws until then, so the scenario fails fast instead of waiting out a timeout.
- `server/test/scenarios/status.ts`: S13 `passing`; S36, S37, S42, S43, S44 `passing` if phase-0a's PRs have merged, else `expected-failure` with a comment naming the PR that flips them; every other id `expected-failure`.
- S28 is not added: it is the one-off release-candidate check of release 4B, outside the suite ([09 §2.3](../09-tests.md)). `docs/release.md` gains a short "Release-candidate checks" section listing S28's steps, so 4B has it written down (§5, item 6).

**Tests:** the scenarios themselves. `status.test.ts` (P0T-10) now also checks each registered id appears in exactly one file, by parsing the files with `typescript`'s parser (fail closed).

**Docs:** `server/test/harness/README.md`: how a phase turns its scenarios (flip the row in `status.ts`; the acceptance PR carries the `scenarios:all` label).

**Release / rollout:** none.

**Done when**

- [ ] Standard checks.
- [ ] `integration.yaml` with `run: all` on this PR: every `passing` scenario passes, every `expected-failure` is reported as an expected failure, all shards inside 30 minutes. The run is linked as phase 0's "reports the expected failures" evidence.

### P0T-19 Contract-test library, upstream-function and native-answer checks

Spec: 0.12 (first half). Depends on: P0T-08.

**Changes**

- `server/test/contract/scan.ts` (new): the shared scanner every contract test uses ([09 §3](../09-tests.md), opening rule). Built on `typescript`'s parser (`ts.createSourceFile`, already installed for `tsc`), not regular expressions:
  - `parseUpstream(relPath)`: reads `vrcx/src/<relPath>`; throws if missing.
  - `findFunction(sf, name)`, `findCaseLabels(fn)`, `findCalls(sf, calleeName | predicate)`, `findMemberCalls(sf, objectName)` (follows `window.X`, `globalThis.X` and a local alias `const api = window.AppApi`).
  - `traceValue(node)`: follows an identifier back through `const`/`let` initialisers and simple assignments in the same function, to the literal, parameter or call it came from.
  - `expectFound(list, what)`: throws "found no <what>" on an empty list. Every helper that returns a list is used through it, so a scan that finds nothing fails.
- `server/test/contract/scan.test.ts` (new): each helper on small fixture sources under `server/test/contract/fixtures/`, including a value passed through two variables, and an empty file making `expectFound` fail.
- `scripts/check-web-app-api.ts` (new): the web-bundle half of the "Native answers" test ([09 §3](../09-tests.md)). Parses every `.js` file under a built web bundle with `acorn` (installed, hoisted from upstream's toolchain), collects `AppApi.<name>` member calls (the global name survives minification), and fails on any name `client-web/shims/app-api.ts` does not provide; fails if it finds no `AppApi` call at all. The server half (the answer table of [06 §7](../06-device-channel.md)) is built in phase 4.
- `.github/workflows/client-desktop.yaml`: after `node scripts/check-client-bundle.ts build/html-web` (`:190`), a step `node scripts/check-web-app-api.ts build/html-web`.
- If phase-0a's 0.1a (database interpolation scan, in phase-0a's P0S-01 with the bound-parameters patch) or 0.1c (access-list scan) merged first with their own scanning code, this PR moves them onto `scan.ts` with no change of rule. If this PR merges first, they build on it. What the database scan needs from the library, so `scan.ts` provides it either way:
  - it reads `vrcx/src/services/database/*.js` as `vrcx:apply` leaves it, so the patched methods (`patches/security/parameterise-user-queries.patch`) are what it sees;
  - `traceValue` tells a method parameter (the case that fails: no method argument may reach SQL text except the table prefix) from a literal, a `dbVars` member, and a local built only from literals and `@parameter` names, which are the classes of the reviewed table in [13 §4.4](../13-access-control.md);
  - the fixtures cover a template that only builds bound parameters' names (the shape of `activityV2.js:350-356` and of the `IN` lists the patch adds, `@id0`, `@id1`, …), which must trace to "constant", and a parameter passed through two locals into SQL text, which must trace to the parameter.

**Tests:** `scan.test.ts`; `server/test/check-web-app-api.test.ts` on a tiny fake bundle (a provided name passes, a missing one fails, no calls fails).

**Docs**

- AGENTS.md §6.2: the item "New `AppApi` methods used from stores/views?" points to `scripts/check-web-app-api.ts` (it stays a manual item for the server half until phase 4).
- `docs/development.md` "Test and check": the bundle check.

**Release / rollout:** none.

**Done when**

- [ ] Standard checks.
- [ ] The Windows bundle job of `client-desktop.yaml` runs the new step green.

### P0T-20 Boot and loaded-modules tests

Spec: 0.12 (second half). Depends on: P0T-10, P0T-11, P0T-19.

**Changes**

- `server/test/boot.integration.test.ts` (new, `pr` set): starts `serve` through the launcher with the module recorder (P0T-11), waits for `Serving on`, stops it, and checks ([08 §3](../08-structure-and-tooling.md), "Boot test"):
  - it booted with no `ERR_MODULE_NOT_FOUND`, missing-export `SyntaxError` or unhandled rejection in its stderr;
  - no loaded module is under `vrcx/src/components/` or `vrcx/src/views/` except `vrcx/src/views/GameLog/sessions/buildGameLogSessions.js` (AGENTS.md §4, "The store graph");
  - every bare specifier whose `parentURL` is outside `node_modules` is declared in `server/package.json`, and the installed version (the resolved directory's `package.json`) equals the root lockfile's version for the `server` importer (`pnpm-lock.yaml`, read with `yaml`, hoisted); it reuses `compareDependencies` from `server/scripts/check-deps.ts` for the range check, which stays in `server-docker.yaml` as the fast check;
  - one copy of each package (`assertOneCopy` from P0T-11, now over every package in the closure);
  - each check fails if its input list is empty.
- `server/test/contract/README.md` (new): the list of contract tests, which item builds each, and the rule that each fails closed. Rows for the later ones (manifest, row router, relay policy, …) name the phase that adds them ([09 §3](../09-tests.md)).

**Tests:** the test itself; `server/test/contract/boot-checks.test.ts` (ordinary suite) runs the pure check functions on recorded fixtures: a view module loaded fails, an undeclared bare specifier fails, a version mismatch fails, an empty record fails.

**Docs**

- AGENTS.md §6.2: the items "Aliased module gained exports, or non-erasable TypeScript?", "New browser global at module or store-setup scope?", "New `src/plugins/index.js`/`router.js` importers?" and "New npm dependency in the server's closure?" say the boot test (`server/test/boot.integration.test.ts`) checks them; the manual `serve` boot step is replaced by `pnpm run test:integration -- boot`.
- AGENTS.md §6.3: the same command.

**Release / rollout:** none.

**Done when**

- [ ] Standard checks; `pnpm run test:integration -- boot` passes.
- [ ] A scratch commit that imports `src/views/Feed/Feed.vue` from a store fails the test (noted in the PR).

## 2. Order and parallelism

```
P0T-01 ──┬─ P0T-02
         ├─ P0T-08 ── P0T-19 ──┐
         └─ (P0T-03, P0T-06, P0T-07 cut no release after it)
P0T-03 ──── P0T-11, P0T-14, P0T-15, P0T-16 (records folder)
P0T-04 ── P0T-05 ── P0T-07
P0T-09 ── P0T-10 ──┬─ P0T-11 ──────┐
                   ├─ P0T-12 ──────┼─ P0T-18
P0T-13 ──┬─ P0T-17 ┘               │
         ├─ P0T-14 (SP4)           └─ P0T-20 (needs P0T-19 too)
         └─ P0T-15 (SP8)
P0T-16 (SP6) independent
```

- Start at once, in parallel: P0T-01, P0T-03, P0T-04, P0T-06, P0T-08, P0T-09, P0T-13, P0T-16.
- P0T-01 should merge before the other tooling PRs, so they cut no release. If it is late, they can still merge; each then cuts a MINOR with no runtime change.
- The critical path to phase 1 is P0T-09 and P0T-13, then P0T-14 (SP4): its answer is due before phase 1 starts.
- P0T-15 (SP8) and P0T-16 (SP6) must be decided before phase 4's 4.1 and 4.4, not before phase 1; they are here so the cursor and outbox shapes are fixed early ([09 §6](../09-tests.md)).
- P0T-18 is the last harness PR; phase-0a's scenario PRs can land before or after it (§4).

## 3. Phase acceptance

Phase 0's acceptance ([10 §2](../10-delivery-plan.md), phase 0 "Accept") mapped to the PRs. Items owned by phase-0a are marked.

| Acceptance item                                                                          | Delivered by                                                                                                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Coverage reports the fork's `.ts` files (0.5)                                            | P0T-02                                                                                                                                      |
| The lint rules run in CI (0.7)                                                           | P0T-04, P0T-05                                                                                                                              |
| The facade check runs, its sentinel failing as expected (0.8)                            | P0T-08                                                                                                                                      |
| knip, dependency-cruiser, actionlint and zizmor report (0.10)                            | P0T-06 (actionlint, zizmor), P0T-07 (knip, dependency-cruiser); both deferred by the owner on 9 December 2026, so this item stays open      |
| The contract tests fail closed (0.12)                                                    | P0T-19 (library, upstream functions, web native answers), P0T-20 (boot, loaded modules); phase-0a's 0.1a and 0.1c scans on the same library |
| The release planner's test (0.14)                                                        | P0T-01                                                                                                                                      |
| Dependency review (0.15)                                                                 | P0T-03 (and the decision records)                                                                                                           |
| The `synchronous` setting has a test (0.3)                                               | phase-0a                                                                                                                                    |
| S36, S37, S42, S43, S44 pass; every legitimate call of 13 passes                         | phase-0a's fixes; the scenario files in P0T-18 (or flipped by phase-0a's PRs)                                                               |
| The scenario suite runs in `integration` within its budget and reports expected failures | P0T-10 (workflow, runner), P0T-18 (S1 to S44), evidence: P0T-18's `run: all`                                                                |
| SP4, SP6 and SP8 have recorded results                                                   | P0T-14, P0T-16, P0T-15 (`docs/decisions/0010` to `0012`)                                                                                    |
| SP5's one-copy check (0.9)                                                               | P0T-11 (`docs/decisions/0009`)                                                                                                              |
| Harness parts: server (0.11a), headless client (0.11b), device and data (0.11c)          | P0T-09, P0T-10; P0T-12; P0T-13, P0T-17, P0T-18                                                                                              |

## 4. Risks and open questions

- **P0T-D1 (owner): do root-manifest changes cut a release?** The planner classes root `package.json` and `pnpm-lock.yaml` as server changes. P0T-07 (knip, dependency-cruiser) and the script lines of P0T-08 and P0T-10 change them, so each would cut a MINOR with nothing new in the image. Options: (a) accept it, and batch the root-manifest edits into P0T-07 so only one MINOR is cut (the script lines of P0T-08 and P0T-10 can move there); (b) the planner reads the root manifest's diff and treats a change to only `scripts` and `devDependencies` as none, and treats `pnpm-lock.yaml` as none when its `importers.server` section and the packages it reaches are unchanged. Recommendation: (a) now, (b) only if later phases need many tool changes. Decide before P0T-07. Recorded as open in [10 §8](../10-delivery-plan.md), with the same recommendation.
- **P0T-D2 (owner): is `integration` a required check?** A required check with a `paths` filter blocks a docs-only PR. Recommendation: yes for its pull-request set, with the workflow running on every PR and its first step ending early (success) when no listed path changed. Recorded as open in [10 §8](../10-delivery-plan.md), where it blocks 0.11a's workflow (P0T-10); this plan would make it required once P0T-18 has merged, so the first required run already holds the phase 0 scenarios.
- **Phase-0a coordination.** S36, S37 and S42 to S44 belong to phase-0a's fixes. Whoever merges second turns them: if phase-0a merges first, P0T-18 adds them as `passing`; otherwise the phase-0a PR flips its rows in `status.ts`. The same for the fail-closed scans of 0.1a and 0.1c and P0T-19's library. Phase-0a's P0S-01 now carries the bound-parameters patch (`patches/security/parameterise-user-queries.patch`), the table-prefix rule, the RPC type checks and the database scan together (decisions D14, 0a-R1 and 0a-R2, [10 §8](../10-delivery-plan.md)). Its severity is low, defence in depth (D15; the threat model is in [13 §1.3](../13-access-control.md)), and phase 0 is ordered by dependency, not urgency, so neither plan has to wait for the other: the only constraint is that the scan and `scan.ts` end up as one library (P0T-19).
- **Boot time on CI.** `serve` can take about two minutes on a runner (AGENTS.md §6.2). Each scenario file that kills the server restarts it. If a shard nears 30 minutes, test files move to the nightly run one at a time, slowest first, recorded in the workflow ([09 §2.3](../09-tests.md)).
- **The fake's default routes drift** as upstream adds login requests. A 404 in the fake's log during `startServer` is reported in the test output; the boot test fails if login does not complete.
- **Windows developers.** The launcher's graceful stop is a kill on Windows; scenarios that need a clean shutdown (S12) are meant for the Linux runners and are marked so.
- **Owner's data in SP4.** The replay copies the owner's database, which holds the VRChat session and secrets. The script refuses the live path and an output inside the repository; the record holds counts only.
- **Anonymisation is the owner's step.** Fixtures come from the owner's own play. `scripts/check-fixtures.mts` catches real-looking user ids; it cannot catch a real world name the owner forgot to list. The owner reviews each fixture before committing it.
- **SP4 fails.** Then D12's fallback applies ([10 §8](../10-delivery-plan.md)); phase 4 changes, phase 1 does not. The owner decides before phase 1 starts.
- **New tools need the owner's agreement** ([08 §5](../08-structure-and-tooling.md), last line; AGENTS.md "Do not install any additional software without permission"): knip and dependency-cruiser as root devDependencies; actionlint and zizmor only in CI. Ask before P0T-06 and P0T-07. Asked: the owner deferred both on 9 December 2026.

## 5. Spec discrepancies

The fifteen items this plan found were folded into the spec on 9 December 2026 ([11 §11.3](../11-review.md), R4-16 to R4-27). Each is kept here, with its number, so the references above still resolve; only item 16 is open.

1. **Tooling items are not "none" under today's planner.** Fixed in the spec, 9 December 2026 ([10 §1](../10-delivery-plan.md), "Tooling is 'none' only after 0.14"; R4-16). The root manifest stays open as decision P0T-D1 ([10 §8](../10-delivery-plan.md)).
2. **The root `package.json` and upstream's share one path in the planner** (`expandPatchFiles`). Fixed in the spec, 9 December 2026: [10 §1](../10-delivery-plan.md) says "the root `package.json`" means the fork's and names the limitation (R4-17). Telling the two apart in the planner is part of P0T-D1's option (b).
3. **0.11b is a MINOR, not "none".** Fixed in the spec, 9 December 2026 ([10 §1](../10-delivery-plan.md); R4-18).
4. **The headless client's alias set must also drop `clock.js`** (`server/aliases.ts:81`). Fixed in the spec, 9 December 2026 ([08 §1.1](../08-structure-and-tooling.md), "minus five"; [09 §1](../09-tests.md); R4-19).
5. **0.11c cannot test the device reader yet.** Fixed in the spec, 9 December 2026: 0.11c builds the fake `LogWatcher`, the reader tests come with 4.4, and the scripted device uses local types until 2.1 and 4.1 ([10 §2](../10-delivery-plan.md) item 0.11c; [09 §1](../09-tests.md); R4-20).
6. **S28 is both "added by 0.11c" and "not in the suite".** Fixed in the spec, 9 December 2026: S1 to S44 except S28, whose steps go in `docs/release.md` ([09 §2](../09-tests.md); [10 §2](../10-delivery-plan.md); R4-21).
7. **0.8's runtime re-export module has no caller in phase 0.** Fixed in the spec, 9 December 2026: its first caller adds it ([08 §3](../08-structure-and-tooling.md); R4-22).
8. **The lint categories need two rules turned off** (`strictNullChecks`; 174 and 178 findings). Fixed in the spec, 9 December 2026 ([08 §5](../08-structure-and-tooling.md) row "Lint"; R4-23).
9. **oxlint version.** Fixed in the spec, 9 December 2026: 1.86.0 ([08 §6](../08-structure-and-tooling.md); R4-23).
10. **SP8's premise about `logContext.Position`** (`LogWatcher.cs:177-184`). Fixed in the spec, 9 December 2026: the patch counts bytes per line, and the spike measures the cost ([09 §6](../09-tests.md); [10 §2](../10-delivery-plan.md) item 0.16; R4-24).
11. **The boot test has no CI home.** Fixed in the spec, 9 December 2026: it runs in `integration.yaml`'s pull-request set with the loaded-modules, one-copy and headless-client boot tests ([08 §3](../08-structure-and-tooling.md); [09 §2.3](../09-tests.md); R4-25).
12. **The harness must also cut the network** (`server/src/cli.ts:802` checks GitHub unless `VRCX_WEB_BUNDLE_UPDATE=0`). Fixed in the spec, 9 December 2026 ([09 §1](../09-tests.md); [10 §2](../10-delivery-plan.md) item 0.11a; R4-25).
13. **The headless desktop client needs a preload** (`window.vrcxDesktopAgent`, `client-desktop/shims/mode.ts:14`). Fixed in the spec, 9 December 2026 ([08 §1.1](../08-structure-and-tooling.md); [09 §1](../09-tests.md); R4-19).
14. **Seventeen importers, sixteen visible** (`shims/quick-search-worker.ts` loads upstream through a `data:` URL). Fixed in the spec, 9 December 2026 ([08 §2](../08-structure-and-tooling.md); R4-26).
15. **The image copies `server/test/`.** Fixed in the spec, 9 December 2026 ([08 §7.3](../08-structure-and-tooling.md), the `.dockerignore` row; R4-27).
16. **Open: the `node:sqlite` importers are miscounted.** [08 §2](../08-structure-and-tooling.md) says `server/src/lock.ts`, `server/src/seen-avatars.ts`, `server/src/shims/sqlite.ts` and `server/src/shims/sqlite-pacer.ts` import `node:sqlite` today, and lists `sqlite-shim.test.ts` and the pacer's test among the test importers; [07 §4](../07-database-worker.md) repeats the test list. Only `server/src/shims/sqlite.ts:23` imports it in `server/src`, and the test importers are `server/test/db-backup.test.ts:12`, `db-import.test.ts:13`, `desktop-mode.test.ts:13`, `http-import.test.ts:11` and `helpers/memory-sqlite.ts:13`; the other files name it in comments only. Harmless for the tests, which are exempt, but dependency-cruiser's allow-list should hold the one real importer (P0T-07). Suggested fix: correct both lists.
