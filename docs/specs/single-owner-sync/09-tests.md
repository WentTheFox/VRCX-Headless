# 09. Tests

Part of the [single-owner sync spec](README.md). This document specifies the test harness, the scenarios that define "done" for each phase, the properties, the contract tests, and the spikes that must pass before the parts that depend on them are built.

## 1. Harness

| Piece | What it is |
|---|---|
| Fake VRChat | A `node:http` server and a `ws` server on a free port, scripted per test: REST replies, pipeline frames, and a log of every request it received. |
| Server under test | The real `serve` command, started as a child process against a scratch database and pointed at the fake. A child process can be killed outright, which the crash scenarios need. |
| Scripted client | About a hundred lines that speak the protocol: connect, resume, call RPC, drop a reply on purpose. |
| Scripted device | Posts device events from a recorded log, with control over batching, resends and restarts. |

A real fake exercises the server's own HTTP, cookie and WebSocket code. Request interceptors would bypass it.

Most scenarios need no browser. After this plan the properties that matter are on the server.

**The harness never opens a real database.** On a developer machine the server's default path is the user's live `VRCX.sqlite3`. The launcher sets `VRCX_DATABASE` and `VRCX_DATA_DIR` to a fresh temporary directory and refuses to start the server unless both resolve inside it.

## 2. Scenarios

Each is written before the code it tests. Most fail on today's code. S1 and S13 can pass today, because the duplicate filter and the pacer cover the simple case; they stay as guards.

| # | Scenario | Passes when | Phase |
|---|---|---|---|
| S1 | The fake sends a friend location change, with two clients connected and again with none | one `feed_gps` row each time; connected clients each receive one `row` | 3 |
| S2 | A client is offline while three friends change state, then reconnects and resyncs | no row is written by the resync, and the client raises no alert | 3 |
| S3 | A client calls an `event` method over RPC | refused | 3 |
| S4 | A client fetches a user whose status changed | the server commits one status row; the other client receives `observed` | 3 |
| S5 | An invite request arrives with auto-accept on and two clients connected | the fake receives one invite and one hide; each client shows "Auto invite sent to …" once | 3 |
| S6 | A setting that drives server behaviour is changed in a client | the server's store has the new value without a restart | 3 |
| S7 | The server is killed and restarted in the middle of a recorded game session | every line has its row, none twice; the player list is rebuilt; `player-left` lines after the restart have rows | 4 |
| S8 | The device reports game stop after a 30-second outage | "left" rows carry the device's time | 4 |
| S9 | A `user-location` frame arrives while a device session is open | no second `gamelog_location` row | 4 |
| S10 | The device vanishes mid-session; later the fake shows the account offline | the session closes; a later `user-location` frame writes a row again | 4 |
| S11 | A client stops reading | closed at the buffer limit; server memory stays flat | 2 |
| S12 | The server is stopped and started | clients resume or resync; upstream's close handler never runs | 2 |
| S13 | 2,000 statements are issued in one turn | event-loop delay stays under 50 ms at the 99th percentile | 1 |
| S14 | Any scripted run | every request to the fake that is not a `GET` and was not caused by a scripted click comes from the server itself. The old-print clean-up is the one listed exception. | 3 |
| S15 | A table lookup and a row push are forced into each order | the row is in the table once | 3 |
| S16 | The fake adds a friend | one friend-log row; after the `changed` reload each client's table shows it once | 3 |
| S17 | The device reports a crash-relaunch event | one `gamelog_event` row | 4 |
| S18 | The scripted device restarts with events still unacknowledged | each is delivered and stored once | 4 |
| S19 | A client's write is stored and its reply is dropped | the retry returns the stored reply; the row exists once | 2 |
| S20 | The server is killed during a client's write | after the restart the retry leaves the row exactly once | 2 |
| S21 | The server is killed during a proxied request to VRChat that is not a `GET` | the client is told the outcome is unknown; the fake received the request at most once | 2 |
| S22 | The server stays unreachable past the retry window | the call rejects and the "not saved" toast is raised once | 2 |
| S23 | A second scripted device posts a past session while the first device's session is open | the second device is told to wait and none of its rows are stored; the first session's player list is unchanged; after that session ends, the second device's rows are stored once | 4 |
| S24 | A device the server has not seen connects with two days of log, part of it already stored | the missing rows from the last 24 hours are added, none twice; older lines are not processed | 4 |
| S25 | The desktop is connected when an automatic VRChat settings backup is due | the desktop stores one backup holding the registry and `config.json`; the server stores none and does not move the last-backup date | 4 |
| S26 | A desktop with a backlog for server A switches to server B, then back | A's events wait on disk while B is used and are stored by A afterwards; B receives none of them | 4 |

S14 uses the server's own record of which caller made each proxied request (`server/src/rpc-caller.js`).

## 3. Contract tests

These turn silent upstream drift into a failing test at the next sync.

| Test | Compares |
|---|---|
| Manifest | the manifest against the method list of `src/services/database` ([05](05-commit-gate.md) §1) |
| Row router | every `event` method that returns a row against the router's sets ([05](05-commit-gate.md) §3.2) |
| Relay policy | the policy table against the `case` labels of `handlePipeline` ([05](05-commit-gate.md) §6) |
| REST observation | the observation table against calls to `applyUser` and `applyCurrentUser` in `src/api/**` and `src/stores/search.js` ([05](05-commit-gate.md) §5.2) |
| Game-log types | the type classes against the `case` labels of `addGameLogEntry` ([06](06-device-channel.md) §4) |
| Native answers | the answer table against the native globals used in the server's loaded modules ([06](06-device-channel.md) §7) |
| Relayed toasts | each relayed toast pattern against a toast text in `src/**` ([05](05-commit-gate.md) §7) |
| Upstream functions | each function in `server/src/upstream/` exists with the expected parameter count ([08](08-structure-and-tooling.md) §3) |
| Loaded modules | the server's module closure against the boundary rule and `server/package.json` ([08](08-structure-and-tooling.md) §3) |

## 4. Properties

Checked with fast-check over generated inputs.

- **Single committer.** For any interleaving of pipeline frames, REST responses, device events and client reconnects, the committed rows equal those of a reference run with one process.
- **Resume.** For any point of disconnection inside the resume window, a client has received every replicated message exactly once.
- **Idempotent ingest.** Sending any prefix of a device stream twice, with a server restart at any point, commits the same rows as sending it once.
- **Retry.** For any point at which a write's reply is dropped, the write is applied once.
- **Codec.** Any value the manifest allows survives the RPC codec in both directions.

## 5. Dry run of server ingest

Before the release that makes the server the committer of game-log rows, the server runs ingest in a mode that computes rows without writing them and compares each with the row the desktop wrote for the same line. Differences are logged with the line.

- It runs on the owner's own server through real play, for at least a week.
- It ends when a week passes with no difference that is not explained.
- The mode is removed after the switch.

This is the check for the largest risk in the plan: an upstream flow behaving differently on the server ([10](10-delivery-plan.md) R1).

## 6. Spikes

Each is a short investigation with a fixed question. The part of the plan that depends on it does not start until it has an answer.

| # | Question | Pass | If it fails | Blocks |
|---|---|---|---|---|
| SP1 | Does oxlint's type check report errors in JavaScript files that use JSDoc types? | an injected type error in a fork `.js` file is reported | use a `tsc` project filtered to fork paths | 0.5 |
| SP2 | Does `$patch` on each settings store change server behaviour without side effects? | S6 passes for one key from each store; no native call or config write loops | the key-to-field table ([05](05-commit-gate.md) §8.1) | 3.5 |
| SP3 | Is the resync procedure safe on a session that has been running for hours, including a desktop mid-game? | S2 and S12 pass; a desktop's player list is the same before and after; no client is logged out | reload the page on resync, as a full sign-in | 2.6 |
| SP4 | Does `addGameLogEntry` on the server produce the same rows as on a desktop, from a recorded log? | rows equal for a recorded session with world changes, videos and a game exit | narrow the processed types; revisit the alternative in [02](02-model.md) §7 | 4.2 |
| SP5 | With `server` as a workspace package, which install gives the image exactly the lockfile's versions, and do the server and upstream's code get one copy of each shared package, in a developer install and in the image? | the built image boots and passes the boot test; the loaded-modules test finds one copy of `vue` and `pinia` in both | `server` stays a standalone package; keep today's install and add a lockfile comparison step ([08](08-structure-and-tooling.md) §7.1) | 0.7 |
| SP6 | Does IndexedDB in the desktop renderer keep its data across restarts and updates of the client? | events written before a restart and before an update are read back | an append-only file through the main process | 4.4 |
| SP7 | Do the three upstream methods that issue their own `BEGIN` work as savepoints inside an outer transaction? | their results and error behaviour are unchanged | record the request before and after the write instead of inside one transaction, and report "unknown" for a retry that lands between | 1.4 |

## 7. Manual checks

Three things need a real desktop and VRChat. They are run once per phase 4 release candidate and recorded in the pull request.

- Auto Change Status changes the account's status when the instance empties and fills.
- Discord shows the game-log location.
- An overlay alert appears once with the overlay setting on "Always".

## 8. End to end in a browser

Five Playwright tests against the built web bundle, the real server and the fake: sign in; a friend's change appears in the Feed once; a game-log row pushed by the server appears in the Game Log; a setting changed in a second tab reaches the first; the client recovers from a server restart.

Playwright downloads browsers. In CI that is part of the job. On a developer machine it is optional and needs the user's agreement.
