# Single-owner sync

A proposal to make the headless server the only process that writes event-derived data, and to give it the game-log data it cannot see today.

- **Status:** proposal, fourth draft. Nothing here is implemented. The first draft was reviewed on 8 December 2026; [11-review.md](11-review.md) lists what the review found and what changed. Five decisions were taken the same day (below). The same day it was checked against everything the app does today ([12-today-and-after.md](12-today-and-after.md)). On 9 December 2026 it was brought up to date with `main` after the `vrcx/` restructure; [11-review.md](11-review.md) §8 lists what changed. The second draft was reviewed again on 9 December 2026, and the third draft took in every finding ([11-review.md](11-review.md) §9). A third review the same day found, among other things, two holes in today's code that phase 0 closes: SQL injected through a database method's argument, and a client-set update repository that every desktop installs from. This fourth draft takes in every finding of that review; [11-review.md](11-review.md) §10 lists each one with the change it led to and where. Later on 9 December 2026 each phase was planned pull request by pull request ([plans/](plans/README.md)); the spec corrections the planners found are folded into the documents that own them, and the owner took the decisions listed below.
- **Severity of the two holes:** low, defence in depth. Only the account's owner can sign in to the server, every RPC caller is authenticated, and the session cookie is `SameSite=Strict`, so the holes matter only if something runs hostile script inside a client, such as a bad dependency or a hostile web bundle. The threat model is written once, in [13-access-control.md](13-access-control.md) §1. They stay in phase 0, ordered by dependency, not shipped first as urgent fixes.
- **Written against:** `main` at `614a76ea`. On 9 December 2026 the whole folder was rechecked against the working tree: `main` at `cb6845e2`, with `vrcx/` at upstream `3db59411` plus the fork's patches.
- **Expected setup:** one server and one client at a time. More clients are supported; [02-model.md](02-model.md) §9 says what happens with two.
- **Scope:** headless mode. A desktop client in local mode, the default for a new install, is upstream's own app and is not affected.

## The problem in one paragraph

The server and every connected client each run all of upstream's logic against one account and one database. One VRChat event is handled once per process: each copy works out what happened, writes rows, raises alerts and sometimes calls VRChat. The copies also drift apart, because only the server polls VRChat and only the desktop sees the game log, and neither tells the other. Agreement is repaired afterwards with a time-window filter and several special-case relays.

## The rule

> Any process may compute. Only the server commits.

A _commit_ is a database row derived from an event, or a VRChat request that changes something (not a GET) that nobody clicked for. Automatic GETs, such as fetching an avatar or a stale profile, may still run in several processes ([01](01-problems.md) §4).

1. Each input has one owner that reads it: the server reads VRChat, a desktop reads its own machine.
2. Only the server commits.
3. Clients keep running upstream's code so the UI is unchanged. Their derived writes go nowhere, and the server sends them what it committed.
4. A device drives its own outputs (toasts, overlay, Discord). The server drives none.
5. Device input reaches the server as an ordered, acknowledged stream of parsed log lines.

## What it guarantees

- The server records everything it can see from VRChat with no client connected.
- Game-log data needs a desktop client. It is kept on the device until the server confirms it is stored, and it is re-read from VRChat's log file after any gap.
- A change a user makes in a client is applied once or not at all, and the user is told which. If that cannot be known when the retry window ends, the client says the outcome is unknown and asks the server (`request.status`) once it can reach it, then reports saved or not saved, or, if the server's record of the request has already been pruned, that the outcome is still unknown ([03-guarantees.md](03-guarantees.md) §5.1).
- A client that was away always ends up showing what the database holds, and writes nothing while catching up.

What can still be lost, and why: [03-guarantees.md](03-guarantees.md) §7.

## Does game-log data reach the database correctly today?

| Data                                                                                  | Verdict                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| World joins, player joins and leaves, portals, video URLs, resource loads, log events | Written by the desktop client with the log line's own timestamp, and protected from duplicates by unique keys. Correct while the server is reachable. A write that fails is dropped and is usually never recovered. |
| World joins, second writer                                                            | The server and every web client also write a world-join row from the API with their own clock. The unique key cannot match it to the log row.                                                                       |
| "Left" rows written when the game closes                                              | Not in the log. Built from the desktop's memory and clock. If that write fails they cannot be rebuilt.                                                                                                              |
| Notifications                                                                         | Not client-side only: the server and every client write them, and the VRChat id keeps the row single. The automatic replies are not single.                                                                         |
| Screenshots, prints, stickers, emoji                                                  | Files on the device, no rows. These stay on the device.                                                                                                                                                             |

Detail and evidence: [01-problems.md](01-problems.md) §2.

## Documents

| File                                                             | Answers                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0-why.md](0-why.md)                                             | Why this beats what the app does today, in one page                                                                                                                                                             |
| [01-problems.md](01-problems.md)                                 | What is wrong today, with the code that shows it                                                                                                                                                                |
| [02-model.md](02-model.md)                                       | Goals, the ownership model, alternatives rejected, what users will notice                                                                                                                                       |
| [03-guarantees.md](03-guarantees.md)                             | What each data path guarantees, where transactions are used, what can still be lost                                                                                                                             |
| [04-sync-channel.md](04-sync-channel.md)                         | The server-to-client channel: messages, resume, resync; RPC retries                                                                                                                                             |
| [05-commit-gate.md](05-commit-gate.md)                           | How client writes are stopped and committed rows are pushed; REST observation; automatic replies; settings                                                                                                      |
| [06-device-channel.md](06-device-channel.md)                     | How game-log lines and game state reach the server; session lifecycle; outputs                                                                                                                                  |
| [07-database-worker.md](07-database-worker.md)                   | Moving SQLite off the event loop; durability settings; fork-owned tables                                                                                                                                        |
| [08-structure-and-tooling.md](08-structure-and-tooling.md)       | Code layout, boundary rules, checks that fail a pull request                                                                                                                                                    |
| [09-tests.md](09-tests.md)                                       | Test harness, scenarios, properties, spikes                                                                                                                                                                     |
| [10-delivery-plan.md](10-delivery-plan.md)                       | Phases, acceptance, rollback, risks, decisions                                                                                                                                                                  |
| [11-review.md](11-review.md)                                     | Findings of the reviews of the drafts                                                                                                                                                                           |
| [12-today-and-after.md](12-today-and-after.md)                   | Every behaviour the plan touches: where it runs today, where it runs after, whether it is kept                                                                                                                  |
| [13-access-control.md](13-access-control.md)                     | What each RPC target lets a client do: allow-lists, database-method arguments, server-only config keys, redaction, the update repository, `Execute` addresses, device endpoints; every legitimate call it keeps |
| [appendix-a-database-methods.md](appendix-a-database-methods.md) | Class of each database method                                                                                                                                                                                   |
| [appendix-b-schemas.md](appendix-b-schemas.md)                   | Message schemas                                                                                                                                                                                                 |
| [appendix-c-queries.md](appendix-c-queries.md)                   | Queries that show the problems in an existing database                                                                                                                                                          |
| [plans/](plans/README.md)                                        | How to build each phase, one pull request at a time: files, tests, docs, release kind, rollback; the owner decisions each pull request waits for                                                                |

Start with 0-why. To decide whether to go ahead, read 01, 02, 03, 10 and 12. Phase 0's security fixes stand on their own: for them, read 01 §8 and 13. To implement a phase, read its plan in [plans/](plans/README.md) (it says where to start and which decisions block which pull request), then the document for that phase, 08 and 09.

## How evidence is marked

Statements about current behaviour were confirmed by reading the code at the lines cited. Upstream paths (`src/**`, `src-electron/**`, `Dotnet/**`) are inside `vrcx/`, as in AGENTS.md; a file called a fork overlay file is copied there from `overlay/`. Names attributed to upstream were checked against vrcx-team/VRCX `master` at `f61760d1` (7 December 2026). Line numbers are those of the pin; `f61760d1` is two commits ahead of it and moves lines in `src/stores/vrcx.js` and the notification store without renaming any function this spec names. Nothing was run against a live server, a real database or VRChat.

Three things were run locally, none of them on real data: SQLite's default sync level on a scratch file, the schema sketch in appendix B against the installed `zod`, and every diagram through Mermaid's parser.

- _Inferred_: a conclusion that combines several reads and was not observed.
- _Audit_: a figure from `issues/` (5 December 2026).
- _Not verified here_: taken from a tool's documentation or release notes and not tried in this repository.

## Terms

| Term        | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| Process     | The server, one browser tab, or one desktop client. Each runs upstream's store graph.                  |
| Replica     | A process's in-memory copy of account state: friends, their locations, the current instance.           |
| Derived row | A row upstream computes from a change in a replica: feed, friend log, game log.                        |
| Commit      | Writing a derived row, or sending a VRChat request that changes something and that nobody clicked for. |
| Device      | A machine running the desktop client.                                                                  |
| Session     | One run of VRChat on a device, as the server tracks it.                                                |
| Seat        | The one device whose session the server follows.                                                       |
| Cursor      | How far into a device's game log the server has committed.                                             |
| Outbox      | The device's on-disk queue of events the server has not yet confirmed.                                 |
| Stream      | One outbox's numbered run of events.                                                                   |
| Request id  | A UUID a client gives each RPC, so the server can recognise a retry.                                   |
| Hub         | The server module that numbers messages and sends them to clients.                                     |
| Link        | The client module that holds the connection to the server.                                             |
| Manifest    | The fork's table that gives every database method a class.                                             |

## Decisions

Taken on 8 December 2026:

- **D1.** The server processes game-log lines itself. The desktop sends lines, not rows.
- **D5.** A client that was away for more than a minute catches up quietly.
- **D6, D7.** New fork modules are TypeScript, with erasable syntax only. `server/` becomes a workspace package, and a `shared/` folder is added. Chosen to keep porting from upstream cheap: none of it touches an upstream-owned file. By 9 December `main` had done both of the first two for all fork code; only `shared/` is left.
- **D11.** The condition for committing this folder, a fix for the agent replay, was met on 9 December (5e8101a9).
- **D10.** The database worker is built first, as phase 1.

Taken on 9 December 2026, after the second review:

- **D9.** The old-print clean-up runs on the server only, both at login and on a print's `created` frame. Its "Old print automatically deleted" toast is relayed to clients as a notice.
- **D12.** The chosen plan is kept over the smaller alternative the second review proposed: the desktop replays from its log after a failed write, game state goes over the agent channel, and only feed, friend-log and notification writes are gated (about 5 to 7 weeks). That alternative leaves the desktop as a second writer and gives no exactly-once user writes, resume or seat rule ([02-model.md](02-model.md) §7.1). Its replay-after-failure step is the fallback if spike SP4 fails. Decided by the owner.

Taken on 9 December 2026, after planning:

- **SQL built from arguments is replaced with bound parameters**, not only checked. A new upstream patch, `patches/security/parameterise-user-queries.patch`, binds the values of `getAvatarHistory`, `setFriendLogCurrentArray` and `getAllUserStats`, and is offered upstream as a plain security fix. The table prefix cannot be bound, so it comes only from a user id the server confirms. The RPC argument checks stay as a second layer, and the contract scan fails on any method argument that reaches SQL text other than the prefix ([13-access-control.md](13-access-control.md) §4.4).
- **`getAvatarHistory` is covered** (plan decision 0a-R1): it is the fourth method that put an argument into SQL text.
- **`initUserTables` accepts the id the server confirms** (plan decision 0a-R2): its signed-in user's, or the one its own `auth/user` call returns, so switching to another saved account works.
- **The two holes are rated low** (above).

Taken on 9 December 2026, while phase 0a was built (plan decisions 0a-R4 to 0a-R10, [10-delivery-plan.md](10-delivery-plan.md) §8):

- **No address policy for `Execute`.** It was dropped as likely to cause problems with proxies and unusual networks for little benefit; a client's `Execute` keeps the `http`/`https` rule and the token-route refusal on every hop. 0a-R3 is moot.
- **Saved logins are guarded minimally.** Clients never see a stored password; it is sent only to its login's endpoint origin and dropped when a write moves the login. A signed-in client can still change which account or endpoint the saved logins use.
- **`Sec-Fetch-Site` decides the origin check** when the browser sends it, and a 30-second window gives tabs refreshing together one session ([13-access-control.md](13-access-control.md) §4.7).
- **Read-only keys, the update repository field and the database checks** follow the plans' recommendations, with legacy 10-character user ids accepted and two more value sites bound.

Five spec decisions are open, each with a recommendation: D2 (tie alerts to committed rows), D3 (build the read worker), D4 (how long the temporary auto-accept list lasts), D8 (Playwright in CI, to be decided before phase 2) and D13 (should `login` take the writer lock, or refuse while `serve` runs?). See [10-delivery-plan.md](10-delivery-plan.md) §8. The plans add smaller open decisions, each blocking a named pull request; [plans/README.md](plans/README.md) lists them with recommendations.
