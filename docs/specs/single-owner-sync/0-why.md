# Why change it

**In short.** Today the server and every open client each handle every VRChat event, and each writes its own copy of it to the one database. A filter then guesses which rows are repeats. As a result, game-log data is lost when the server is briefly unreachable, some rows are written twice, some automatic replies are sent more than once, and the server never knows whether you are in a game. The proposal gives each kind of data one owner and lets only the server write. The app looks and behaves the same. The data comes out right, and survives restarts and network drops. Phase 0 also closes holes in today's code that let a signed-in client read the server's VRChat session and secrets over RPC, including through database methods that build SQL from their arguments, and choose the installer every desktop client installs without a click. Only the account's owner can sign in, so these are low-severity, defence-in-depth fixes: they matter only if hostile script runs inside a client ([13](13-access-control.md) §1).

## Today

```mermaid
flowchart LR
    V["VRChat"] --> S["Server"]
    V -. "relayed" .-> W["Browser"]
    V -. "relayed" .-> D["Desktop"]
    G["Game log"] --> D
    S -->|writes| DB[("Database")]
    W -->|writes| DB
    D -->|writes| DB
```

Every process works out the same rows, and every one of them writes.

| Problem                                                                   | What you see                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Detail                                                 |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| The same event is written by several processes                            | Doubled world joins. A filter guesses at other repeats using 10-second and 30-minute windows, and forgets everything when the server restarts.                                                                                                                                                                                                                                                                                                                                           | [01](01-problems.md) §2.3 G4, §3                       |
| A game-log write that fails is dropped                                    | Joins, leaves and world visits missing after a server restart or a network drop while you play                                                                                                                                                                                                                                                                                                                                                                                           | [01](01-problems.md) §2.3 G1, G2                       |
| The rows written when the game closes come only from the desktop's memory | If that one write fails, the record of who was in your last instance is gone                                                                                                                                                                                                                                                                                                                                                                                                             | [01](01-problems.md) §2.3 G5                           |
| A client catching up after a server restart works out every change again  | A burst of feed rows stamped with the time of the catch-up, some for changes the server already recorded, in every connected client                                                                                                                                                                                                                                                                                                                                                      | [01](01-problems.md) §3                                |
| Automatic replies run in every process                                    | An invite request can be answered more than once                                                                                                                                                                                                                                                                                                                                                                                                                                         | [01](01-problems.md) §4                                |
| The server cannot see the game                                            | Auto Change Status does not work. Discord shows VRChat's view of your location, not the game's.                                                                                                                                                                                                                                                                                                                                                                                          | [01](01-problems.md) §2.3 G8                           |
| The server sends native calls through to the desktop                      | Overlay alerts doubled under some settings                                                                                                                                                                                                                                                                                                                                                                                                                                               | [01](01-problems.md) §5                                |
| All database work runs on the server's one thread                         | A heavy page can freeze the server for seconds; 12.8 seconds was measured                                                                                                                                                                                                                                                                                                                                                                                                                | [01](01-problems.md) §7                                |
| Each client caches settings                                               | A client with an old copy can overwrite a newer setting                                                                                                                                                                                                                                                                                                                                                                                                                                  | [01](01-problems.md) §6                                |
| Any signed-in client can call almost anything on the server               | Nothing, while every client runs only the app's own code: only the owner can sign in. If hostile script ran in a client (a bad dependency, a hostile web bundle), it could read the server's VRChat session cookies and its own login secrets, through the settings or through SQL injected into a database method's argument; plant fake users in the caches the public API serves; and set the repository every desktop installs updates from. Low severity, fixed as defence in depth | [01](01-problems.md) §8, [13](13-access-control.md) §1 |

The fork already patches several of these one by one: a duplicate filter, relays for settings and group instances, and the Current Instance snapshot passed through a setting. Each patch is more code to keep in step with upstream, and none fixes the cause.

## After

```mermaid
flowchart LR
    V["VRChat"] --> S["Server"]
    G["Game log"] --> D["Desktop"]
    D -->|"log lines, confirmed"| S
    S -->|"the only writer"| DB[("Database")]
    S -->|"VRChat events, stored rows"| W["Browser"]
    S -->|"VRChat events, stored rows"| D
```

One rule: **any process may work things out, but only the server writes.**

- The server reads VRChat. The desktop reads its own machine and sends the game log to the server, which confirms each line once it is stored.
- Only the server writes event data. Clients run the same upstream code as now, so the screens do not change. Their copies of those writes go nowhere, and the stored rows arrive from the server.
- Each device drives its own alerts, overlay and Discord presence.

## Why this wins

|                                                                        | Today                                           | After                                                                                                              |
| ---------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Rows per event                                                         | one per process, then filtered                  | one                                                                                                                |
| Game log during a server restart or network drop                       | lost                                            | kept on the desktop until the server confirms it                                                                   |
| Your own change (a note, a favourite, a setting) during a network blip | can be lost without a word                      | retried and applied once, and you are told whether it was saved                                                    |
| Automatic replies                                                      | up to one per process                           | one                                                                                                                |
| The server knows you are in a game                                     | no                                              | yes, from the desktop's reports                                                                                    |
| A heavy page                                                           | can freeze the server                           | a slow query no longer blocks the server; handling a very large result still does, unless the read worker is built |
| The server's VRChat session and secrets                                | readable by any signed-in client                | never sent to a client; database methods bind their values instead of building SQL from them (phase 0)             |
| Where the desktops install updates from                                | any signed-in client can choose the repository  | only the operator can (phase 0)                                                                                    |
| Fork code that works around the design                                 | duplicate filter, two relays, the agent channel | removed                                                                                                            |

It fits this fork for two reasons.

- **Upstream code stays as it is.** The change sits behind seams the fork already owns: the database stand-in on clients, the native stand-ins on the server, and the connection between them. No upstream call site is edited, so syncing new features from vrcx-team/VRCX stays as cheap as it is today ([10](10-delivery-plan.md) §6).
- **The server is already the natural owner.** It runs all the time and owns the VRChat login and the database. The proposal makes it the only writer of event data as well, instead of one writer among several.

Everything the app does today keeps working. [12](12-today-and-after.md) lists each behaviour, where it runs now and where it runs after.

## Why not something smaller

- **A better duplicate filter** still leaves several processes writing, so it still has to guess. It cannot bring back game-log rows that were never written.
- **A retry queue on the desktop** keeps the desktop as a second writer, and the server stays blind to the game. Auto Change Status and the doubled world joins stay broken ([02](02-model.md) §7).
- **The smaller plan the second review proposed**, about 5 to 7 weeks, fixes most of what users see: the desktop replays its log after a failed write, game state reaches the server over the agent channel, and only feed, friend-log and notification writes are gated. It still leaves the desktop as a second writer, a user's change with no reliable "saved" or "not saved", and no resume or seat rule. It was weighed and not taken (decision D12, [02](02-model.md) §7.1); its replay step is the fallback if the server cannot reproduce the desktop's game-log rows.
- **Clients that only display what the server sends** would mean rewriting upstream's interface, which this fork cannot maintain.

## What it costs

- About 25 to 30 working weeks, including the spikes, the tooling and the upstream syncs that fall in that time, plus the calendar time of the dry run on real data, which needs at least ten complete play sessions and so follows when the owner plays ([09](09-tests.md) §5). The work items alone add up to about 18 to 23 weeks, worked out from their sizes ([10](10-delivery-plan.md) §1).
- Six phases (0 to 5), each released and checked on its own ([10](10-delivery-plan.md)); [plans/](plans/README.md) splits each into pull requests. Phase 0 also fixes today's code: it stops clients reading the server's VRChat session and secrets over RPC or choosing where desktops install updates from, checks where a cookie-authenticated request came from, closes a socket when its session is revoked, and closes coverage and web-bundle gaps ([13](13-access-control.md), [01](01-problems.md) §8, §9). These are defence in depth, rated low, and are built in the order their dependencies need, not rushed out first. The SQL fix is a new patch that binds the database methods' values, offered upstream as a plain security fix. It breaks no call a client makes today, with one exception: a client can no longer set the update repository unless the operator allows it (`VRCX_ALLOW_CLIENT_UPDATE_REPO=1`). Phase 0's items that change server code ship as MINOR releases ([10](10-delivery-plan.md) §1). The database worker comes next, as phase 1, because every later phase relies on it.
- New fork code to maintain: the sync channel, the device channel and the database worker. In exchange, the agent channel, the duplicate filter, two relays, the stream shims and the SQLite pacer are deleted.
- At an upstream sync, a new database method, game-log type, pipeline event or setting has to be classified before the tests pass. Today the same change goes in silently and turns up later as a bug. The extra work depends on what the release changes: about 2 hours for a light release, 1 to 3 days for a heavy one that adds many settings reads or rewrites a store the plan hooks (v2026.07.18 to v2026.09.16 added 70 settings reads and rewrote the notification settings and Discord presence stores). That time is budgeted inside the estimate above ([10](10-delivery-plan.md) §6.2).
- Game-log data still needs the desktop client, as it does today. If you play while the desktop client is closed, those lines are read from VRChat's log files when it starts again, as long as VRChat still keeps them.
