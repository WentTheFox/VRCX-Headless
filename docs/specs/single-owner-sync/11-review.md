# 11. Review of the first draft

Part of the [single-owner sync spec](README.md). The first draft was one file. It was reviewed against the code on 8 December 2026, in two passes: the design as written, then every path for data loss. This page lists what was found and what changed. Each finding was checked by reading the code cited in the document named in the last column.

## 1. Design defects

| # | Finding | What it would have caused | Change | Where |
|---|---|---|---|---|
| A1 | The draft stopped the desktop's game-log writes one release before the server could compute those rows. | No game log between two releases. | Those writers stay callable until the release that turns server ingest on. | [05](05-commit-gate.md) §1 |
| A2 | A server restart during play lost the server's player list. Upstream skips a `player-left` line for a player it does not know, and re-reading from a time could replay a `location` line that clears the list. | Missing "left" rows after every restart. | The open session is stored. The server rebuilds from the database with upstream's own function. The position is stored per line. | [06](06-device-channel.md) §4, §5.3 |
| A3 | A device that vanished without reporting the game stopped left the server's "game running" flag set for ever. | No API world-join rows for later play on another device. Auto Change Status acting on a stale player list. | A detached state and three rules that close the session. | [06](06-device-channel.md) §5.4 |
| A4 | Friend-log rows were pushed like feed rows, but upstream adds its own entry to the table before the write. | Every friend-log entry shown twice. | A `changed` message and a re-read. | [05](05-commit-gate.md) §4 |
| A5 | A pushed row and a table lookup can arrive in either order. | A row shown twice, or wiped by an older lookup result. | Rows are held while a lookup is in flight and skipped by `rowId`. | [05](05-commit-gate.md) §3.3 |
| A6 | Settings were replicated to every client as state patches. | Setter side effects skipped on other clients, for example a theme not applied. | Patches go to the server only. Clients keep today's mechanism. | [05](05-commit-gate.md) §8 |
| A7 | The resync used upstream's friends refresh, which does not mute alerts, and would have reset a desktop's live player list from the database. | An alert burst on every reconnect. A wrong player list mid-game. | The resync clears the "friends loaded" flag and runs the login-time load. A desktop first waits for its outbox. | [04](04-sync-channel.md) §7 |
| A8 | The crash-relaunch row is computed from knowledge only the device has. | That row never written. | The desktop forwards it as a line. | [06](06-device-channel.md) §6 |
| A9 | Web clients were to apply device state through upstream setters whose side effects were not checked. | Unknown. | The existing Current Instance snapshot is kept and the server publishes it. | [06](06-device-channel.md) §9 |
| A10 | A time-based cache on proxied `GET`s. | Stale data after a write. | Only requests in flight at the same moment are shared. | [05](05-commit-gate.md) §5.3 |
| A11 | Device event numbers restarted when the renderer reloaded. | Events dropped as already seen. | Numbers belong to a stream with its own id. | [06](06-device-channel.md) §1 |
| A12 | The order of device events at start-up was not defined. | A game-running report processed before the replayed lines it belongs after. | Stored events, then replay, then one initial state, then live. | [06](06-device-channel.md) §3 |
| A13 | The server's own settings writes were not relayed. | Clients not seeing a value the server changed. | Every config write is published. | [05](05-commit-gate.md) §8.3 |
| A14 | A backlog from a reconnecting device pushed thousands of rows one by one. | A client busy inserting rows it will reload anyway. | Past 200 rows a second the client reloads the table once. | [05](05-commit-gate.md) §3.4 |
| A15 | Retrying one line after a failed write. | A second pass over `player-left` finds the player gone and writes nothing. | Ingest stops, rebuilds from the database, then takes the events again. | [06](06-device-channel.md) §4 |

## 2. Data-loss paths

| # | Finding | What it would have caused | Change | Where |
|---|---|---|---|---|
| B1 | The device outbox was in memory. | A desktop restart during an outage lost the game's start and stop times and the crash-relaunch row. | The outbox is on disk and survives a restart. | [06](06-device-channel.md) §3 |
| B2 | A user's write had no retry, and many call sites drop the promise. | A short network drop loses a memo, a favourite or a setting, with no message. | Request ids, retries, a server-side record, and one toast when it still fails. | [03](03-guarantees.md) §5 |
| B3 | A retried request to VRChat could be sent twice. | Two invites, or two status changes. | The server records the request before and after the call. An unknown outcome is reported and not resent. | [03](03-guarantees.md) §5 |
| B4 | The replay buffer was bounded by count only. | On a quiet account a client resuming after an hour replays that hour through upstream's handlers, which raise alerts stamped "now". | The buffer covers 60 seconds. A longer gap resyncs. | [04](04-sync-channel.md) §4 |
| B5 | The draft proposed `synchronous=NORMAL`. | An acknowledged write lost in a power cut. | `FULL`, set explicitly. It is already the default of the build in use. | [07](07-database-worker.md) §5 |
| B6 | Deleting the pacer's flush left no rule for shutdown. | Queued writes lost at exit. | Shutdown waits for the worker's queue. | [07](07-database-worker.md) §2 |
| B7 | A retry of a slow read would start it again. | Two copies of the slowest query. | A repeat waits for the run in progress. | [04](04-sync-channel.md) §10 |
| B8 | A dropped client write returned a bare value. | A caller that chains `.catch` on it throws and skips its alert. | It returns a promise, as today. | [05](05-commit-gate.md) §2 |
| B9 | `addFriendLogHistory` was gated as a whole. | "Friend request sent" and "cancelled" entries, which only the clicking client creates, never stored. | The class is decided by entry type. | [appendix A](appendix-a-database-methods.md) §2 |
| B10 | The notification writers a log line reaches were gated with the feed writers. | Notifications recovered from the game log not stored until server ingest was on. | They change class with the game-log writers. | [05](05-commit-gate.md) §1 |
| B11 | `begin` and `commit` are facade methods a client can call. | A transaction held open across two requests. | Class `server`. | [appendix A](appendix-a-database-methods.md) §6 |
| B12 | Nothing said what the server captures alone, or what remains lossy. | No way to judge the design against "the server captures everything". | A guarantee per path and a list of what can still be lost. | [03](03-guarantees.md) |

## 3. Statements corrected

| Draft said | Correct |
|---|---|
| Alerts are already held back during the resync's refresh. | They are not. `refreshFriends` leaves the "friends loaded" flag set. |
| Client shims are 1,811 lines. | `client-web` and `client-desktop` together are about 2,800. |
| Two stream reconnect shims. | Three: `stream-reconnect.js`, `stream-frames.js`, `pipeline-relay.js`. |
| Four `vrcx-headless-*` frames. | Two are frames. The other two strings are User-Agent values. |
| Processing a line can wait for a world name. | The world's group name is not awaited. The wait is for a video's title. |
| "No new alias is needed." | None is expected. The boot test decides. |
| Tool behaviour stated as fact. | Marked *not verified here* where it comes from documentation, with a spike where the plan depends on it. |

## 4. Added

- What users will notice, by phase ([02](02-model.md) §8).
- Security requirements for the new endpoints ([04](04-sync-channel.md) §8).
- Rollback and data compatibility ([10](10-delivery-plan.md) §5).
- A dry run of server ingest before the switch ([09](09-tests.md) §5).
- Seven spikes with a pass condition and a fallback ([09](09-tests.md) §6).
- Sizes per item ([10](10-delivery-plan.md) §2).
- The list of audit fixes this plan makes unnecessary ([10](10-delivery-plan.md) §4).

## 5. Checked and kept

- **Moving auto-accept to the server before server ingest loses nothing.** Without a game-log location upstream falls back to the API location, which the server has.
- **Desktop and server both run upstream's game-log flow.** The desktop's UI reads state that flow sets, so removing it from the desktop would mean rewriting that UI.
- **Unknown-player lookups stay single.** The desktop's lookup passes through the proxy, and the server learns the user from the response before it processes the same line.
- **A game-log line is not wrapped in one transaction with its position.** The order of operations gives the same result without holding the only writer during a network wait ([03](03-guarantees.md) §6).

## 6. Found after the second draft

Raised by the question "what if two clients connect?" on 8 December 2026.

| # | Finding | What it would have caused | Change | Where |
|---|---|---|---|---|
| C1 | A second desktop's events were acknowledged and dropped while another device held the seat. | That desktop's past sessions lost. | Its events wait on its disk until no session is open. | [06](06-device-channel.md) §5.5 |
| C2 | A desktop the server had not seen started from the newest row any device had stored. | A second desktop's own earlier play skipped. | A new device replays its last 24 hours; unique keys drop what is already stored. | [06](06-device-channel.md) §2 |
| C3 | A replay after days away looks up every unknown player it meets. | A burst of VRChat requests. | Risk R12, measured in the dry run. | [10](10-delivery-plan.md) §7 |
| C4 | The expected setup, one client, was not stated. | A reader could not tell what the multi-client parts are for. | Stated, with what happens with two. | [02](02-model.md) §9 |
| C5 | Once the server was the only sender, the "Auto invite sent" and "Auto declined" toasts would have stopped appearing in clients, and the draft accepted that. | A visible regression. Auto Change Status's toast would never reach a client either. | The server relays these toasts as `notice` messages. | [05](05-commit-gate.md) §7 |
| C6 | Where the fork's tools, scripts, configs and CI jobs go was not stated, and `check-deps.js` was to be deleted with nothing taking over its version check. | Fork entries in upstream's root files, conflicting or lost at each sync; after an upstream dependency bump, possibly two copies of Vue and Pinia in the server. | All of it goes in fork-owned files. The loaded-modules test keeps the version check and adds a one-copy check. SP5 proves it before the workspace change. | [08](08-structure-and-tooling.md) §7 |

## 7. Checked against what the app does today

Raised on 8 December 2026 by two questions: does the plan keep upstream syncs working, and does it keep everything the app does today? Every behaviour checked is in [12](12-today-and-after.md).

| # | Finding | What it would have caused | Change | Where |
|---|---|---|---|---|
| C7 | The automatic VRChat settings backup works today only because the server reads the registry through the agent channel, which phase 4 removes. | No automatic backups. The server would still move the shared last-backup date, so the desktop would not take one either. | The desktop's loop takes the backup, and the fork's early return covers the server. Scenario S25. | [06](06-device-channel.md) §7 |
| C8 | Four names were called upstream's that are fork patches inside upstream files: `handleGameLogNotification`, `GetNotificationLog`, `recordNotificationDelivery` and the friend-request import rule. | A sync conflict there read as an upstream change to the contract, not as a fork patch to re-apply. | Labelled as fork patches. [10](10-delivery-plan.md) §6.1 lists them. | [08](08-structure-and-tooling.md) §3 |
| C9 | The temporary auto-accept list was described as module state in each process. It is kept per app, survives an app restart or update, and only the app that turned it on answers. | D4's proposal would have cleared it at every server redeploy, which today's app restart does not. | Today's behaviour described. D4's proposal changed. | [05](05-commit-gate.md) §7 |
| C10 | The desktop's server switcher was not considered. | Events recorded for one server sent to another. | One outbox, stream and cursor per server. Scenario S26. | [06](06-device-channel.md) §5.6 |
