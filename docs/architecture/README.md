# How the app works

How the headless server, the browser client and the desktop client work together in headless mode: who reads each input, who writes the database, the channels between them, and what each guarantees. Each part has its own document, listed under [The parts](#the-parts); [AGENTS.md](../../AGENTS.md) §1–§4 has the fork's layout, the seams with upstream and the rules for changing upstream code.

A desktop client in local mode, the default for a new install, is upstream's own app with its own database and none of this applies to it.

## The problem

Every process runs upstream's whole store graph: the server, each browser tab and each desktop client. That is what keeps the UI upstream's own. But upstream's flows mix three things in one function: the state the UI needs, the alerts, and the database write. If every process acted on what it saw, one VRChat event would be written once per process, automatic replies would be sent once per process, and the game log, which only a desktop can read, would be lost whenever its write to the server failed. Agreement would have to be guessed afterwards.

## The model

> Any process may compute. Only the server commits.

A **commit** is a database row derived from an event (a feed row, a friend-log entry, a game-log row, a notification), or a request to VRChat that changes something (anything but a `GET`) that nobody clicked for. Automatic `GET`s, such as fetching a profile to show it, still run wherever upstream's code reaches them.

| Input                                                                  | Read by                                                 | Committed by         | What clients receive                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------- |
| VRChat pipeline frame                                                  | the server, the account's only pipeline connection      | the server           | the raw frame, for their own state; the rows the server committed                 |
| VRChat REST answer, whoever asked                                      | the server, which proxies every request                 | the server           | the answer, applied by the server too and sent to the other clients as `observed` |
| Game-log line, game and SteamVR state                                  | the desktop on that machine, which forwards it in order | the server           | the rows the server committed; the Current Instance view                          |
| Timers: polling, refreshes, Auto Change Status                         | the server                                              | the server           | the results, as above                                                             |
| A user's change in a client (a memo, a favourite, a setting, a delete) | that client                                             | the server, over RPC | the change, where another client needs it                                         |

```mermaid
flowchart LR
    V["VRChat pipeline and REST"] --> S["Server<br/>(upstream's stores, the only writer)"]
    G["VRChat log on the PC"] --> D["Desktop client"]
    D -->|"device channel: log lines and game state, acknowledged"| S
    S -->|"writes, on a worker thread"| DB[("VRCX.sqlite3")]
    S -->|"sync channel: frames, committed rows, settings"| W["Browser client"]
    S -->|"sync channel"| D
    W -->|"RPC: reads, the user's changes, VRChat requests"| S
    D -->|"RPC"| S
```

Clients keep running upstream's code, so the screens do not change. On a client the `database` facade is the fork's own stand-in: a write derived from an event returns nothing and is not sent, upstream's own `if (row)` keeps it out of the table, and the row arrives from the server instead. Upstream's call sites are not edited. How each method is classed and how committed rows reach a client's tables is in [commit-gate.md](commit-gate.md).

This is safe because the server sees every input a client sees: pipeline frames reach clients only through the server, REST answers only through the server's proxy (which applies them itself), and game-log lines only through the device channel. So nothing a client derives is the only record of an event.

**Alerts stay on each device.** A toast, a sound, the overlay, Discord presence and text-to-speech come from the device's own copy of the state, as upstream raises them. Gating them would mean patching upstream's many alert call sites. The cost is that a client whose state is stale can alert for something the server did not record; resync keeps that rare, and catch-ups the server runs or a client runs are muted.

**What stays on the device:** tailing and parsing the VRChat log (`Dotnet/LogWatcher.cs`, upstream's own contract with the JavaScript side), process and SteamVR detection, everything that touches local files or hardware (screenshots, prints, stickers, the registry, the VRChat cache, launching the game), every output, the machine-local settings in `VRCXStorage`, and the UI's own state. See [device-channel.md](device-channel.md).

## Guarantees

Each holds in the code named; the tests that check them are in [testing.md](testing.md).

- **The server records what it can see with no client connected**, and the rows are the same with or without clients (`server/test/scenarios/properties/single-committer.integration.test.ts`).
- **A client cannot commit an event-derived row.** The `db` RPC target refuses every method the database manifest classes `event` (`shared/protocol/db-manifest.ts`, `server/src/http/rpc-db-policy.ts`).
- **No client sends a change to VRChat that nobody clicked for**: the automatic replies, the old-print clean-up and the temporary auto-accept list run on the server only (`server/src/sync/notification-relay.ts`, `server/src/features/temp-auto-accept.ts`; `server/test/contract/automatic-requests.test.ts`).
- **A client sees what was committed, in order.** A `row`, `changed` or `config` message is published only after its write commits (`afterCommit` in `server/src/db/gateway.ts`), and every replicated message is numbered: a client applies them in order with no gap, or resumes, or rebuilds its state without writing a row ([sync-channel.md](sync-channel.md)).
- **Game-log data is kept until the server has stored it.** The desktop keeps each event in an outbox on disk until the server acknowledges it, re-reads VRChat's log after any gap, and a line resent after a lost reply is stored once (`client-desktop/device/outbox.ts`, `server/src/device/stream-queue.ts`, the tables' unique keys). A line that cannot be processed becomes a dead letter and never stops the rest ([device-channel.md](device-channel.md)).
- **A user's change is applied once or not at all.** Each RPC carries a request id kept across its retries, and a repeat is answered from the server's record. A database or settings write commits with its record, so the user is always told which. A request the server passes on to VRChat is recorded in two steps, before and after, so a server stopped between them leaves its outcome unknown (`interrupted`): the client says it cannot tell rather than guessing. "Not saved" is said only when no attempt can have run; while the outcome is still being looked up, the client says so and asks again once the server is back (`shared/link/rpc.ts`, `server/src/http/rpc-reliability.ts`).
- **A stale write to a whole-value setting is refused**, never silently overwritten (`server/src/db/config-versions.ts`).
- **No SQL runs on the server's event loop** in `serve`, `pipeline` or `login`, and another caller's statement never runs inside someone else's transaction ([database-worker.md](database-worker.md)).
- **The server's VRChat session and saved passwords never reach a client**, and no database-method argument reaches SQL text ([access-control.md](access-control.md)).

What can still be lost or repeated, and why: [`docs/known-limitations.md`](../known-limitations.md).

## One client or several

The usual setup is one server and one client at a time; more work. Each client follows the same stream and shows the same committed rows. Each device raises its own alerts for what it sees. Several desktops may connect, but the server follows one desktop's game session at a time (the game seat): another desktop's events wait while it is held ([device-channel.md](device-channel.md)).

## The parts

| Document                                 | What it covers                                                                                                                                                                      | Main code                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [sync-channel.md](sync-channel.md)       | The server-to-client stream `/api/sync`: messages, ordering, resume, resync, the settings snapshot, protocol versions, and RPC reliability                                          | `server/src/sync/`, `shared/link/`, `server/src/http/rpc-reliability.ts`                                                                                           |
| [commit-gate.md](commit-gate.md)         | How client writes are stopped and committed rows pushed: the database manifest, the client database stand-in, row push, re-read sets, REST observation, automatic actions, settings | `server/src/commit/`, `shared/protocol/db-manifest.ts`, `shared/link/row-router.ts`, `server/src/ingest/rest-observer.ts`                                          |
| [device-channel.md](device-channel.md)   | How a desktop sends the game log and game state, the outbox, the game seat, server ingest and game sessions                                                                         | `client-desktop/device/`, `server/src/device/`, `server/src/ingest/`                                                                                               |
| [desktop-agent.md](desktop-agent.md)     | The windowless desktop agent: .NET loading, stored-session refresh, custom CA, device channel, loopback UI bridge, no-tab state host and packaging                                  | `client-desktop/agent/`, `client-desktop/state-host/`, `client-desktop/packaging/`, `overlay/src-electron/desktopDeviceAgent.js`, `serverHttp.js`, `serverList.js` |
| [database-worker.md](database-worker.md) | SQLite on a worker thread, scopes and transactions, the fence and write lock, maintenance, shutdown, the fork's tables                                                              | `server/src/db/`                                                                                                                                                   |
| [access-control.md](access-control.md)   | What a signed-in client may call, saved logins, `Execute`, the update repository, origin checks, the device routes                                                                  | `server/src/rpc-access.ts`, `server/src/http/rpc-db-policy.ts`, `server/src/request-origin.ts`                                                                     |
| [testing.md](testing.md)                 | The harness, scenarios, property and contract tests, benchmarks, and what is checked by hand                                                                                        | `server/test/`                                                                                                                                                     |

The reasons behind the larger choices are in [`docs/decisions/`](../decisions/README.md).

## Where the code lives

- `server/` runs upstream's stores and data layer unmodified (AGENTS.md §3) with the fork's own channels around them.
- `shared/protocol` is the wire contract both sides load: message schemas, the RPC codec and access lists, the database manifest, the settings-key table, the device channel's schemas and the protocol version. `shared/link` is the clients' end of the sync channel. `shared/settings` applies a committed setting to a process's stores.
- `client-web/` and `client-desktop/` are the clients' seam shims: they install the link, the database and config stand-ins, and the desktop's device reader. `client-desktop/agent/` is the windowless desktop agent, serving the renderer through the loopback bridge; `client-desktop/state-host/` runs the store graph with no tab open; `client-desktop/packaging/` holds the Linux/Windows install files. The lightweight build is headless-server-only; Electron stays for local mode.

Two boundaries are enforced by lint (`oxlint.config.mts`): `shared/` imports nothing from `vrcx/` or `server/`, and client code imports nothing from `server/`. `shared/link` reaches upstream only through the actions the client shims pass in (`shared/link/actions.ts`), so it can run under any client and in the test harness. Only `server/src/db/` opens a SQLite connection.
