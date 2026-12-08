# Single-owner sync

A proposal to make the headless server the only process that writes event-derived data, and to give it the game-log data it cannot see today.

- **Status:** proposal, second draft. Nothing here is implemented. The first draft was reviewed on 8 December 2026; [11-review.md](11-review.md) lists what the review found and what changed. Five decisions were taken the same day (below). The same day it was checked against everything the app does today ([12-today-and-after.md](12-today-and-after.md)).
- **Written against:** `main` at `614a76ea`.
- **Expected setup:** one server and one client at a time. More clients are supported; [02-model.md](02-model.md) §9 says what happens with two.
- **Keep private for now:** [01-problems.md](01-problems.md) §5 describes how the agent channel replays native calls, which `issues/` tracks as unfixed. Treat this folder like `issues/`.

## The problem in one paragraph

The server and every connected client each run all of upstream's logic against one account and one database. One VRChat event is handled once per process: each copy works out what happened, writes rows, raises alerts and sometimes calls VRChat. The copies also drift apart, because only the server polls VRChat and only the desktop sees the game log, and neither tells the other. Agreement is repaired afterwards with a time-window filter and several special-case relays.

## The rule

> Any process may compute. Only the server commits.

A *commit* is a database row derived from an event, or a VRChat request that nobody clicked for.

1. Each input has one owner that reads it: the server reads VRChat, a desktop reads its own machine.
2. Only the server commits.
3. Clients keep running upstream's code so the UI is unchanged. Their derived writes go nowhere, and the server sends them what it committed.
4. A device drives its own outputs (toasts, overlay, Discord). The server drives none.
5. Device input reaches the server as an ordered, acknowledged stream of parsed log lines.

## What it guarantees

- The server records everything it can see from VRChat with no client connected.
- Game-log data needs a desktop client. It is kept on the device until the server confirms it is stored, and it is re-read from VRChat's log file after any gap.
- A change a user makes in a client is applied exactly once, or the user is told it was not saved.
- A client that was away always ends up showing what the database holds, and writes nothing while catching up.

What can still be lost, and why: [03-guarantees.md](03-guarantees.md) §7.

## Does game-log data reach the database correctly today?

| Data | Verdict |
|---|---|
| World joins, player joins and leaves, portals, video URLs, resource loads, log events | Written by the desktop client with the log line's own timestamp, and protected from duplicates by unique keys. Correct while the server is reachable. A write that fails is dropped and is usually never recovered. |
| World joins, second writer | The server and every web client also write a world-join row from the API with their own clock. The unique key cannot match it to the log row. |
| "Left" rows written when the game closes | Not in the log. Built from the desktop's memory and clock. If that write fails they cannot be rebuilt. |
| Notifications | Not client-side only: the server and every client write them, and the VRChat id keeps the row single. The automatic replies are not single. |
| Screenshots, prints, stickers, emoji | Files on the device, no rows. These stay on the device. |

Detail and evidence: [01-problems.md](01-problems.md) §2.

## Documents

| File | Answers |
|---|---|
| [0-why.md](0-why.md) | Why this beats what the app does today, in one page |
| [01-problems.md](01-problems.md) | What is wrong today, with the code that shows it |
| [02-model.md](02-model.md) | Goals, the ownership model, alternatives rejected, what users will notice |
| [03-guarantees.md](03-guarantees.md) | What each data path guarantees, where transactions are used, what can still be lost |
| [04-sync-channel.md](04-sync-channel.md) | The server-to-client channel: messages, resume, resync; RPC retries |
| [05-commit-gate.md](05-commit-gate.md) | How client writes are stopped and committed rows are pushed; REST observation; automatic replies; settings |
| [06-device-channel.md](06-device-channel.md) | How game-log lines and game state reach the server; session lifecycle; outputs |
| [07-database-worker.md](07-database-worker.md) | Moving SQLite off the event loop; durability settings; fork-owned tables |
| [08-structure-and-tooling.md](08-structure-and-tooling.md) | Code layout, boundary rules, checks that fail a pull request |
| [09-tests.md](09-tests.md) | Test harness, scenarios, properties, spikes |
| [10-delivery-plan.md](10-delivery-plan.md) | Phases, acceptance, rollback, risks, decisions |
| [11-review.md](11-review.md) | Findings of the reviews of the drafts |
| [12-today-and-after.md](12-today-and-after.md) | Every behaviour the plan touches: where it runs today, where it runs after, whether it is kept |
| [appendix-a-database-methods.md](appendix-a-database-methods.md) | Class of each database method |
| [appendix-b-schemas.md](appendix-b-schemas.md) | Message schemas |
| [appendix-c-queries.md](appendix-c-queries.md) | Queries that show the problems in an existing database |

Start with 0-why. To decide whether to go ahead, read 01, 02, 03, 10 and 12. To implement a phase, read the document for that phase, then 08 and 09.

## How evidence is marked

Statements about current behaviour were confirmed by reading the code at the lines cited. Names attributed to upstream were checked against vrcx-team/VRCX `master` at `f61760d1` (7 December 2026). Nothing was run against a live server, a real database or VRChat.

Three things were run locally, none of them on real data: SQLite's default sync level on a scratch file, the schema sketch in appendix B against the installed `zod`, and every diagram through Mermaid's parser.

- *Inferred*: a conclusion that combines several reads and was not observed.
- *Audit*: a figure from `issues/` (5 December 2026).
- *Not verified here*: taken from a tool's documentation or release notes and not tried in this repository.

## Terms

| Term | Meaning |
|---|---|
| Process | The server, one browser tab, or one desktop client. Each runs upstream's store graph. |
| Replica | A process's in-memory copy of account state: friends, their locations, the current instance. |
| Derived row | A row upstream computes from a change in a replica: feed, friend log, game log. |
| Commit | Writing a derived row, or sending a VRChat request nobody clicked for. |
| Device | A machine running the desktop client. |
| Session | One run of VRChat on a device, as the server tracks it. |
| Seat | The one device whose session the server follows. |
| Cursor | How far into a device's game log the server has committed. |
| Outbox | The device's on-disk queue of events the server has not yet confirmed. |
| Stream | One outbox's numbered run of events. |
| Request id | A UUID a client gives each RPC, so the server can recognise a retry. |
| Hub | The server module that numbers messages and sends them to clients. |
| Link | The client module that holds the connection to the server. |
| Manifest | The fork's table that gives every database method a class. |

## Decisions

Taken on 8 December 2026:

- **D1.** The server processes game-log lines itself. The desktop sends lines, not rows.
- **D5.** A client that was away for more than a minute catches up quietly.
- **D6, D7.** New fork modules are TypeScript, with erasable syntax only. `server/` becomes a workspace package, and a `shared/` folder is added. Chosen to keep porting from upstream cheap: none of it touches an upstream-owned file.
- **D10.** The database worker is built first, as phase 1.

Six are open, each with a recommendation: [10-delivery-plan.md](10-delivery-plan.md) §8.
