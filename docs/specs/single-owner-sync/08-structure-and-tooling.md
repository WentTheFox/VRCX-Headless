# 08. Code structure and tooling

Part of the [single-owner sync spec](README.md). This document specifies where the new code lives, which imports are allowed, and the checks that fail a pull request.

## 1. Layout

```
shared/
  protocol/        wire contract: message schemas, database manifest, relay policy,
                   game-log type classes, RPC codec, protocol version
  link/            client link: state machine, browser and electron transports
server/src/
  boot/            cli, lifecycle, paths, lock, backup
  host/            running upstream under Node: globals, app, shims, native answers
  upstream/        the only server files that import src/** to call upstream functions
  ingest/          pipeline tap, REST observer, device ingest
  commit/          commit gate, row and change publishing
  sync/            hub, client sessions, replay buffer, heartbeat
  device/          registry, seat, session, cursor
  db/              worker, gateway, fork-owned tables and their migrations
  http/            routes, auth, rpc, static files, public API
  features/        user cache, entity cache, seen avatars, API keys, updates
client-web/        bootstrap and seam shims, built on shared/link
client-desktop/    the same, plus device/: reader and outbox
```

- `shared/` is a plain folder. Clients import it by relative path or a Vite alias from the fork's own alias files. It is not added to the root `package.json`, whose dependency block is taken from upstream at each sync.
- The server's resolve hook (`server/hooks.mjs`) treats `shared/**` as it treats `src/**`, and the image copies the folder (`server/Dockerfile`, `.dockerignore`).
- Existing server files move into these folders when a phase rewrites them. A move with no other change is its own commit.

## 2. Boundary rules

| Rule | Reason |
|---|---|
| `shared/protocol` imports nothing but the schema library | every process loads it |
| Clients import from `shared/` and never from `server/` | two shims reach into `server/src` today |
| Only `server/src/db/` imports `node:sqlite` | one owner of the connection |
| Only `server/src/upstream/` and the client seam shims import `src/**` | one list of what the fork needs from upstream |
| No import cycles in fork code | readability |
| The modules the server loads include nothing under `src/components` or `src/views` except the one allowed file | the store-graph problem in AGENTS.md §4 |

The first five are static and are checked by dependency-cruiser. The last is checked by a boot test (§3).

## 3. The upstream contract

`server/src/upstream/` re-exports the functions in upstream files that the fork calls. All but one are upstream's own, checked against vrcx-team/VRCX `master` at `f61760d1`. `handleGameLogNotification` is a fork patch inside an upstream file, listed in the patch inventory. An upstream change to that file can conflict with it, as it can today.

| Function | Used by |
|---|---|
| `applyUser`, `applyCurrentUser` | REST observation |
| `addGameLogEntry`, `parseRawGameLog`, `tryLoadPlayerList` | device ingest, session rebuild |
| `runUpdateIsGameRunningFlow`, `runLastLocationResetFlow` | session state |
| `notificationStore.handleGameLogNotification` (fork patch) | notification lines |
| the settings stores' `$patch` | settings |

Client-side, the row router and the resync procedure use store actions named in [04](04-sync-channel.md) §7 and [05](05-commit-gate.md) §3.2.

Two tests cover this surface:

- **Contract test.** Imports each function and checks it exists with the expected number of parameters.
- **Boot test.** Starts the server against a scratch database, records the modules it loaded, and checks the last boundary rule. It also checks that every package in that closure is declared in `server/package.json`, at the root lockfile's version, and is loaded as one copy (§7).

After an upstream sync these tests say what moved. Together with the manifest, relay-policy and type-class tests they replace six manual items in the AGENTS.md §6.2 checklist ([10](10-delivery-plan.md) §6).

## 4. Language

New fork modules are TypeScript with erasable syntax only.

- Node 24 strips the types at load [6], the server's hook already handles `.ts`, and Vite handles the client side. No build step is added.
- `erasableSyntaxOnly` and `verbatimModuleSyntax` are on, so nothing is written that Node cannot strip [5].
- Existing JavaScript is converted when a phase rewrites the file. That covers most of the transport and shim files.
- Only fork paths are TypeScript, so upstream merges are unaffected. Where upstream declares types (its `src/api/**` is now TypeScript, and many coordinators carry JSDoc), checking fork code against them turns a changed upstream signature into a failing check at the next sync instead of a fault at run time.
- The repository's TypeScript stays at upstream's version (6.0.3 installed). *Not verified here:* TypeScript 7 is the mainline compiler but its Vue support is still pre-release [2][3], which is why the fork does not add it.

## 5. Checks

"Fork paths" means `server/`, `shared/`, `client-web/` and `client-desktop/`. Every row fails a pull request unless marked otherwise.

| Area | Check | Notes | Tried in this repository |
|---|---|---|---|
| Format | `oxfmt --check` over fork paths, with upstream's `oxfmt.config.mts` as it is, from a fork script | One formatting-only commit first, so later diffs are clean. Fork code is formatted like upstream's. | tool installed; not run on fork paths |
| Lint | a fork oxlint config under `server/`, over fork paths | Upstream's config and its advisory job are untouched. The fork config turns on the `correctness`, `suspicious` and `perf` categories, `import/no-cycle`, `no-restricted-imports` for §2, and the promise rules `no-floating-promises` and `no-misused-promises`, which target the dropped-promise bugs in [01](01-problems.md) §7. | oxlint 1.86.0 and oxlint-tsgolint installed; rules not run |
| Types | `oxlint --type-aware --type-check` on fork paths, strict | *Not verified here:* it reports type errors only for the files it lints [12], so upstream's files cannot fail the fork's check, and type-aware linting is documented as stable [11]. Whether it covers JavaScript with JSDoc is spike SP1. Fallback: a `tsc` project under `server/` with output filtered to fork paths. Flags follow `@tsconfig/strictest` [8]. | no |
| Boundaries | dependency-cruiser | Works on JavaScript, TypeScript and Vue without ESLint [19]. Encodes §2. Report-only for a week, then blocking. | no |
| Dead code | knip | Unused files, exports and dependencies, and packages used but not declared [22]. Report-only for a week, then blocking. | no |
| Schemas | Zod 4 API | `zod` 3.25.76 is installed and exposes `zod/v4` with JSON Schema export. `zod` is added to `server/package.json`. | yes |
| Tests | Vitest projects in `server/vitest.config.js`: `protocol`, `server`, `client-shims`, `integration`. The root `vitest.config.js` stays upstream's suite. | Coverage thresholds: 90% lines and branches for `shared/protocol`; 80% for the gate, ingest, sync, device and db folders [44]. | Vitest 5.0.5 installed |
| Property tests | fast-check | See [09](09-tests.md) §4. | no |
| End to end | Playwright against the web bundle | Five tests. *Not verified here:* Playwright's Electron support is experimental [47], so the desktop is covered below the UI. | no |
| Container | the image installs from the lockfile | `server` becomes a workspace package, declared in `pnpm-workspace.yaml`. That file and the lockfile are the fork's own (upstream uses npm); the root `package.json` is not changed. The exact install command is settled by spike SP5, which boots the built image. `check-deps.js`'s job moves into the loaded-modules test (§7). | no |
| Workflows | actionlint and zizmor | Static checks for the workflow files [54][55]. | no |
| Supply chain | dependency review on pull requests; `pnpm audit` weekly | The 14-day `minimumReleaseAge` stays. | no |
| Hooks | lefthook pre-commit: format and lint staged files | Optional for contributors. CI is the gate. | no |
| Decisions | MADR records in `docs/decisions/` [57] | One per decision in [10](10-delivery-plan.md) §8. | no |

Nothing in this table is installed by writing this document. Each is a development dependency added to `server/package.json` in phase 0 (§7), with the user's agreement.

## 6. What was checked locally

| Fact | Value |
|---|---|
| Node | 24.21.0, bundling SQLite 3.53.4 and undici 7.29.1 |
| SQLite `synchronous` in WAL mode with no pragma set | 2 (`FULL`); compile options `DEFAULT_SYNCHRONOUS=2`, `DEFAULT_WAL_SYNCHRONOUS=2` |
| `zod` | 3.25.76, with `zod/v4` and `toJSONSchema` |
| oxlint, oxlint-tsgolint | 1.86.0, 7.0.2003 |
| TypeScript | 6.0.3 |
| Vitest | 5.0.5 |
| Electron | 45.1.0 |

## 7. Where the fork's tooling lives

An upstream sync merges upstream's root files, and AGENTS.md §6.1 says to take upstream's dependency block and CI jobs wholesale. A fork entry in those files would conflict at every sync, or be lost when the merge takes upstream's side. So nothing in this plan goes there.

| Fork addition | Goes in | Not in |
|---|---|---|
| Tool packages: the oxlint plugin, dependency-cruiser, knip, fast-check, Playwright, lefthook, `zod` | `server/package.json`, which already holds the fork's tests | the root `package.json` |
| Scripts for the fork's checks | `server/package.json`, run with `pnpm --filter` | the root `package.json`'s `scripts` |
| Lint, type-check, boundary and test configs | under `server/` | the root `oxlint.config.mts`, `oxfmt.config.mts`, `tsconfig*.json` and `vitest.config.js`, which are upstream's |
| CI jobs | a fork-owned workflow; `server-docker.yaml` runs the server tests today | `.github/workflows/ci.yaml` |
| The lefthook hook | installed by hand with `pnpm exec lefthook install` | a root `prepare` script |

Upstream's own root configs do not reach the new folders. Its `tsconfig*.json` files include only `src/` and `src-electron/` (plus a few build scripts), and its Vitest config only `src/**`. Its oxlint config ignores only `build/` and `Dotnet/`, so upstream's advisory lint job also lints fork folders. That is harmless and needs no change. All checked against vrcx-team/VRCX `master` at `f61760d1`.

### 7.1 One copy of each shared package

The server loads upstream's stores and the fork's modules in one process. Both must get the same copy of `vue`, `pinia` and the other packages upstream's code imports. Two copies mean two Pinia instances, and the stores stop seeing each other.

Today `server/scripts/check-deps.js` keeps the versions in `server/package.json` equal to the root's, in `server-docker.yaml`. With `server` as a workspace package, equal versions may not be enough. *Not verified here:* pnpm can install the same version twice when its peer dependencies resolve differently in the two packages.

- The loaded-modules test takes over `check-deps.js`'s job and adds one: every package the server loads is declared in `server/package.json` at the root lockfile's version, and resolves to one directory on disk.
- Spike SP5 checks this in a developer install and in the built image. If one copy cannot be guaranteed, `server` stays a standalone package as today, and a lockfile comparison step is added to the image build instead.
- An upstream dependency bump needs the same bump in `server/package.json`, as it does today. The test names the package.

### 7.2 Engines and packages

- One Node range for the repository: the root's `>=24.15.0`. `server/package.json` says `>=22.5.0` today.
- `zod` and any other package the server's closure loads are declared in `server/package.json`. The boot test enforces it.

## 8. Sources

Read on 8 December 2026 from official documentation, release notes and the npm registry.

- [2] TypeScript 7.0 announcement. https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
- [3] TypeScript 7.1 RC. https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-rc/
- [5] `erasableSyntaxOnly`. https://www.typescriptlang.org/tsconfig/erasableSyntaxOnly.html
- [6] Node 24 TypeScript support. https://nodejs.org/docs/latest-v24.x/api/typescript.html
- [8] `@tsconfig/strictest`. https://raw.githubusercontent.com/tsconfig/bases/main/bases/strictest.json
- [11] Oxlint type-aware linting. https://oxc.rs/blog/2026-07-22-type-aware-linting-stable
- [12] Oxlint type-aware guide. https://oxc.rs/docs/guide/usage/linter/type-aware
- [19] dependency-cruiser. https://github.com/sverweij/dependency-cruiser/releases
- [22] Knip. https://knip.dev/blog/knip-v6
- [31] Centrifugo, history and recovery. https://centrifugal.dev/docs/server/history_and_recovery
- [38] Node 24 `node:sqlite`. https://nodejs.org/docs/latest-v24.x/api/sqlite.html
- [40] Node asynchronous SQLite API, open pull request. https://github.com/nodejs/node/pull/62015
- [41] SQLite write-ahead logging. https://www.sqlite.org/wal.html
- [42] SQLite pragmas. https://www.sqlite.org/pragma.html
- [44] Vitest 5. https://main.vitest.dev/blog/vitest-5
- [47] Playwright Electron API. https://playwright.dev/docs/api/class-electron
- [49] Node `perf_hooks`. https://nodejs.org/docs/latest-v24.x/api/perf_hooks.html
- [54] actionlint. https://github.com/rhysd/actionlint/releases
- [55] zizmor. https://github.com/zizmorcore/zizmor/releases
- [57] MADR. https://adr.github.io/madr/
