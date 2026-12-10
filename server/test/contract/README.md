# Contract tests

A contract test compares something the fork relies on with what upstream's code does now. Upstream drift then fails a test at the next sync, rather than a user's server. The full list, with what each compares, is in the spec's [contract tests](../../../docs/specs/single-owner-sync/09-tests.md) section.

**Every one fails closed.** A scan that finds nothing fails, and so does one that cannot find the file, function or `case` labels it reads. Each helper in `scan.ts` that returns a list is used through `expectFound`, and each check in `boot-checks.ts` throws on an empty input. Scans of upstream source use a parser (`typescript` here, `acorn` for a built bundle), not regular expressions.

## In place

| Contract               | Test                                                                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upstream functions     | `upstream-functions.test.ts`, with the facade check `pnpm run typecheck:upstream` (`upstream-facades.check.ts`)                                                                                                                                |
| Database interpolation | `../db-interpolation-contract.test.ts`, on `db-interpolation-scan.ts`                                                                                                                                                                          |
| Access lists           | `../rpc-client-calls.test.ts`                                                                                                                                                                                                                  |
| Native answers         | the server's half: `../native-answers.test.ts`, on `module-closure.ts` (the files the server can load, by its own resolve hook). The web client's half: `scripts/check-web-app-api.mts` on a built bundle, in CI's client bundle job           |
| Loaded modules         | `../boot.integration.test.ts`, on `boot-checks.ts` (unit tests in `boot-checks.test.ts`) and `../harness/one-copy.ts`: no missing module or export, no view module, declared dependencies at the lockfile's versions, one copy of each package |
| Relay policy           | `relay-policy.test.ts`: every `handlePipeline` label on exactly one list of `shared/protocol/relay-policy.ts`                                                                                                                                  |
| Router reload          | `router-reload.test.ts`: the table reload in `client-web/shims/table-reload.ts` against the Feed and Game Log loaders                                                                                                                          |
| Login loaders          | `login-loaders.test.ts`: every upstream `watch` on `isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded` against the resync's decisions in `client-web/shims/resync-loaders.ts`                                                               |
| Headless client boot   | `../headless-client-boot.integration.test.ts`                                                                                                                                                                                                  |
| Manifest               | `../db-manifest.test.ts`: every facade method the server runs has one class in `shared/protocol/db-manifest.ts`; `../rpc-client-calls.test.ts`: every upstream `database.*` call is in it                                                      |
| Friend-log types       | `friend-log-types.test.ts`: the types upstream passes to `addFriendLogHistory`, and `addFriendLogHistoryArray`'s one caller                                                                                                                    |
| REST observation       | `rest-observation.test.ts`: every upstream call of an `apply…` function, and of the handlers the server applies answers with, is observed (with its argument as written), exempt or not observed                                               |
| Row router             | `row-router.test.ts`: every database writer that returns a row has a set in `shared/protocol/row-sets.ts`, and every `type` upstream's feed and game-log lookups produce maps to its table                                                     |
| Automatic requests     | `automatic-requests.test.ts`: no client sends a mutating request to VRChat that nobody clicked for                                                                                                                                             |
| Alert sinks            | `alert-sinks.test.ts`: every alarm, window flash, speech call and toast or overlay notification goes through the calls the resync mutes                                                                                                        |
| Settings table         | `settings-table.test.ts`: `shared/protocol/settings-keys.ts` against upstream's settings initialisers                                                                                                                                          |
| Settings watchers      | `settings-watchers.test.ts`: every `watch` on a settings store has a decision                                                                                                                                                                  |
| Config keys            | `config-keys.test.ts`: every config key the server writes has a decided fate on the sync channel                                                                                                                                               |
| Auto-accept shim       | `temp-auto-accept-shim.test.ts`: the clients' replacements offer every export of the fork's temporary auto-accept module                                                                                                                       |
| Relayed toasts         | `relayed-toasts.test.ts`: each toast the server relays as a notice (`server/src/commit/notices.ts`) still matches the text upstream raises                                                                                                     |
| Game-running flow      | `game-running-flow.test.ts`: the ingest tests' stand-in for upstream's game-running flow follows its order                                                                                                                                     |
| Game-log reads         | `gamelog-database-callers.test.ts`: upstream's player-list loader is the only caller of `getGamelogDatabase`, which the server answers with no rows                                                                                            |

The two boot tests run in `pnpm run test:integration`; the rest in `pnpm run test:server`.

## Still to come

Each is added with the feature whose table it checks:

- with server-side game-log ingest: **Game-log types**, **Ingest location**.
