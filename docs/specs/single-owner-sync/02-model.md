# 02. Target model

Part of the [single-owner sync spec](README.md). This document states what the change must achieve, who owns what afterwards, and why this shape was chosen over the alternatives.

## 1. Goals

Each goal is checked by a scenario in [09-tests.md](09-tests.md).

| # | Goal | Checked by |
|---|---|---|
| 1 | One committer. A row derived from an event is written by exactly one process. | S1, S3, S9, S16 |
| 2 | One sender. An automatic VRChat request is sent by exactly one process. | S5, S14 |
| 3 | The server captures everything it can see with no client connected. | S1 with no client; [03](03-guarantees.md) §2 |
| 4 | Device data arrives complete. A server restart, a network drop or a desktop restart during play loses no game-log row, and neither does a second desktop. | S7, S8, S10, S17, S18, S23, S24 |
| 5 | No silent loss of a user's change. It is applied exactly once, or the user is told. | S19 to S22 |
| 6 | Replicas converge. A client that reconnects ends up with the server's state without writing a row or raising an alert burst. | S2, S12, S15 |
| 7 | The server's event loop stays free. No database call holds it. | S13 |
| 8 | The fork's surface on upstream is small, listed in one place and checked by tests. | contract tests |
| 9 | Every rule above is enforced by a check that fails a pull request. | [08](08-structure-and-tooling.md) |

## 2. Non-goals

- **Thin clients.** Clients keep upstream's store graph. The UI is upstream's, and replacing the stores would fork every view.
- **Offline use.** A client without its server stays unusable, as now. A change made while the server is unreachable is retried for a minute and then reported, not queued.
- **Several VRChat accounts on one server.**
- **Moving the log parser.** `Dotnet/LogWatcher.cs` stays on the device. It is upstream code, and its output format is upstream's own contract with the JavaScript side.
- **Exact alerts.** A toast is per device and best effort. Rows are exact.
- **Repairing old rows.** Duplicates already in a database stay. A clean-up command could follow, like the existing `dedupe-group-changes`.
- **The security findings in `issues/`.** They are fixed on their own branches. [10](10-delivery-plan.md) §3 says where this plan depends on them.
- **mDNS discovery, always-on TLS and first-run database upload.** Separate work. The link module is where they would attach.

## 3. Constraints

- The six invariants in AGENTS.md §2 apply unchanged: no upstream call site is edited, replacements go behind seams, and every edit to an upstream-owned file gets a patch-inventory row.
- Clients and server always share a MINOR version (AGENTS.md §10). A change to the wire contract ships as a MINOR release, so the two sides never have to speak different versions.

## 4. Ownership

| Input | Read by | Commits rows and automatic requests | What clients receive |
|---|---|---|---|
| VRChat pipeline frame | server | server | the raw frame, for replica state; committed rows |
| VRChat REST response, whoever asked | server (it is the proxy) | server | the observed object; committed rows |
| Game-log line; game and SteamVR state | that desktop, which forwards it in order | server | committed rows; the Current Instance snapshot |
| Timers: 5-minute poll, hourly refresh, Auto Change Status | server | server | results, as above |
| A user's action in a client: memo, favourite, setting, delete | that client | server, over RPC as now | a change notice where another client needs one |

```mermaid
flowchart LR
    VRC["VRChat pipeline and REST"] --> ING
    subgraph SRV["Server"]
        ING["Ingest"] --> UP["Upstream stores"]
        UP --> GATE["Commit gate"]
        GATE --> DB[("VRCX.sqlite3, via a worker")]
        GATE --> HUB["Sync hub"]
        ING --> HUB
        API["RPC and VRChat proxy"] --> DB
        API -->|"responses observed"| ING
    end
    subgraph DESK["Desktop client"]
        LW["LogWatcher, game state"] --> DR["Device reader"]
        DR --> DUP["Upstream stores (replica)"]
        DUP --> OUT["Toasts, overlay, Discord"]
    end
    subgraph WEB["Web client"]
        WUP["Upstream stores (replica)"]
    end
    DR -->|"device events: HTTP, acknowledged"| ING
    HUB -->|"sync channel: WebSocket"| DUP
    HUB -->|"sync channel: WebSocket"| WUP
    DUP -->|"RPC: reads, user writes, VRChat proxy"| API
    WUP -->|"RPC: reads, user writes, VRChat proxy"| API
    API --> VRC
```

## 5. Why "compute anywhere, commit once"

Upstream's flows mix three things in one function: state updates the UI needs, alerts, and the database write. They cannot be separated without editing upstream. What the fork can do, at a seam it already owns, is decide where the write goes.

Each feed and game-log event ends in the same shape (`src/coordinators/userEventCoordinator.js:131-135`, `src/coordinators/gameLogCoordinator.js:435-446`):

```js
notificationStore.queueFeedNoty(feed);             // alert
sharedFeedStore.addEntry(feed);                    // overlay feed
const persistedFeed = await database.addGPSToDatabase(feed);
if (persistedFeed) {
    feedStore.addFeedEntry(persistedFeed);         // table in the UI
}
```

`database` on a client is the fork's own Proxy. If it returns nothing for an event-derived write, upstream's own `if (persistedFeed)` keeps the entry out of the table. The row then arrives from the server and is added through the same `addFeedEntry`. Upstream is not edited.

This pattern holds for the five feed writers (seven call sites) and the game-log writers. It does not hold for the friend log, where upstream adds the entry to its table before the write (`src/coordinators/friendRelationshipCoordinator.js:224`). [05](05-commit-gate.md) §4 covers that case.

**Alerts are left alone.** The alert functions are called from about forty upstream sites, and gating them would mean patching five store actions at run time. A device alerting from its own replica is also the right behaviour. The cost is that a stale replica can alert for something the server did not record; the resync procedure keeps replicas fresh so this is rare.

### The property that makes this safe

The server sees every input a client sees:

- pipeline frames reach clients only through the server;
- REST responses reach clients only through the server's proxy, and the server applies them to its own replica ([05](05-commit-gate.md) §5);
- game-log lines are forwarded by the device ([06](06-device-channel.md)).

So anything a client could derive, the server can derive too. A client's dropped write is never the only record of an event. A contract test keeps the REST part true as upstream adds endpoints.

## 6. What stays on the device

- Tailing and parsing the log (`LogWatcher.cs`), process and SteamVR detection.
- Everything that touches local files or hardware: screenshots, prints, stickers and emoji, the registry, the VRChat cache, launching and closing the game, the crash relaunch.
- All outputs: desktop toasts, tray dot, window flash, VR overlay, XSOverlay, OVR Toolkit, Discord presence, text-to-speech, sound.
- Machine-local settings in `VRCXStorage`.
- UI state.

## 7. Alternatives considered

| Alternative | Why not |
|---|---|
| **Desktop keeps committing game-log rows, through a retry queue.** Smallest change. | The database still depends on the desktop's build and cache (G6). The queue would hold database method calls, which change with upstream, where the log line format is stable. The server stays blind to game state (G8), so Auto Change Status and the second world-join writer are not fixed. Two committers keep the "who writes what" question open for every new method. |
| **Server processes row-producing lines alone; the desktop receives its game state from the server.** No duplicate work. | `addGameLogEntry` also updates state the desktop UI reads directly: last-seen times, join history, the avatar list, the overlay. Pushing all of it means a fork-owned copy of upstream's switch statement that must track every upstream change. Some row-producing cases also act on the device (the video-error prompt). |
| **Thin clients.** | Forks the whole UI. |
| **Gate alerts as well as rows.** | Forty call sites, run-time patching of upstream store actions, and no gain in data correctness. Can be revisited with the measurement in [10](10-delivery-plan.md) R7. |

The chosen design has the desktop and the server both run upstream's game-log flow on the same lines. Its costs are stated where they arise: the server must track a game session ([06](06-device-channel.md) §5), and both processes look up unknown players ([05](05-commit-gate.md) §5.3).

## 8. What users will notice

| Change | Phase |
|---|---|
| Pages that read a lot of data no longer stall the server. | 1 |
| A change that could not be saved is reported. A brief network drop no longer loses it. | 2 |
| A client that was away for more than a minute catches up quietly instead of raising alerts for old events. | 2 |
| A client older than the server is refused with a clear message instead of misbehaving. | 2 |
| The Game Log page in a browser updates live. Today it shows new rows only after a re-query. | 3 |
| Pressing Refresh no longer adds feed rows or raises a burst of alerts. | 3 |
| Settings that drive automatic behaviour (auto-accept, Auto Change Status, YouTube lookup, game-log options) take effect at once. Today they need a server restart. | 3 |
| Auto-accept and auto-decline are sent once. | 3 |
| The temporary auto-accept list is answered by the server, so it keeps working while the app that turned it on is closed. How long it lasts is decision D4. | 3 |
| Auto Change Status works, and its "Status automatically changed" toast appears in clients. Neither happens today. | 4 |
| Overlay, XSOverlay and OVR Toolkit alerts are no longer doubled under "Always", "Outside VR" or "Game Closed". | 4 |
| Game-log rows survive a server restart, a network drop or a desktop restart during play. | 4 |
| On the desktop, a Game Log row appears when the server has stored it, a few milliseconds later than now. | 4 |
| Discord presence is driven by the desktop client from its own game log, as in upstream VRCX, so it changes as soon as you change world. Today the server drives it through the desktop from VRChat's API view of your location. | 4 |

## 9. One client or several

The expected setup is one server and one client at a time: a desktop client, or a browser.

The design does not depend on that, and it is not over-built for it. The core problem exists with one client: the server and that client are already two processes running the same logic, so every duplicate in [01](01-problems.md) happens with one client connected.

A second client is one browser tab away, so any number is handled:

| Setup | What happens |
|---|---|
| One desktop client | The case the design is built around. |
| A desktop client and a browser, or two browser tabs | Both show the same data, and only the server writes. A setting changed in one reaches the other ([05](05-commit-gate.md) §8.2). Each raises its own alerts. |
| Two desktop clients, the game running on one | The one running the game holds the seat. The other's game-log events wait on its disk and are stored when the session ends ([06](06-device-channel.md) §5.5). |
| Two desktop clients, the game running on both | One game is processed at a time. The second waits until the first reports its game stopped. |
| A desktop client connecting for the first time | It replays the last 24 hours of its own log ([06](06-device-channel.md) §2). |

Little of the plan exists only for a second client. Settings between clients is today's mechanism, unchanged. Publishing observed objects and the seat are small parts of items 3.3 and 4.1 ([10](10-delivery-plan.md) §2). Refusing a second client instead would leave a forgotten tab showing stale data, or lose a second desktop's game log.

Today a second desktop client replaces the first's native connection (`docs/known-limitations.md`), and every client writes its own copy of each event.
