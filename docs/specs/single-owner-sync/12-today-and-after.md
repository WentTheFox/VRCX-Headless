# 12. What the app does today, and after

Every behaviour in the area this plan changes: where it runs today, where it runs after, and whether it is kept. The list covers the README's "What this fork adds" and the upstream behaviour the plan moves. It was checked against `main` at `614a76ea` on 8 December 2026.

| Status | Meaning |
|---|---|
| Kept | Same behaviour for the user. The process doing the work may change. |
| Better | Same feature, without a fault it has today. Listed in [02](02-model.md) §8. |
| Changed | A difference the user can notice. Listed in [02](02-model.md) §8. |
| Was missing | A gap this check found in the plan. The plan now covers it. |

## 1. The fork's own features

| Feature | Today | After | Status | Where |
|---|---|---|---|---|
| Server is the only writer of the database | The server writes. Clients send their writes over RPC, and the server and every client each write event rows; a time-window filter drops repeats. | The server writes event rows. Clients send only user actions. | Better | [05](05-commit-gate.md) |
| Browser client kept in sync | `/api/stream` relays VRChat frames; each client works out the rows again. | `/api/sync` relays the frames and pushes the rows the server stored, with resume and resync. | Better | [04](04-sync-channel.md) |
| Game log tailing | The desktop reads the log, processes each line and writes rows over RPC. A failed write is dropped. | The desktop reads and processes each line for its own screen. The line goes to the server in an acknowledged stream, and the server stores the row. | Better | [06](06-device-channel.md) |
| VR overlay, XSOverlay, OVR Toolkit alerts | The desktop raises them. Under some settings the server raises them through the desktop as well, so they appear twice. | The desktop raises them, once. | Better | [01](01-problems.md) §5 |
| Discord Rich Presence | The server drives it through the desktop, from VRChat's API view of your location. | The desktop drives it from its own game log. | Changed | [06](06-device-channel.md) §8 |
| Registry backup and restore dialog | Desktop. | Desktop. | Kept | |
| Automatic VRChat settings backup | The server's hourly loop reads the registry and VRChat's `config.json` through the desktop and stores the backup in the shared settings. | The desktop's loop takes it every hour and stores it in the shared settings. | Was missing | [06](06-device-channel.md) §7 |
| Automatic restore when VRChat's settings are missing (Linux hosts) | Desktop, at start. | Desktop, at start. | Kept | |
| World data in screenshots | The desktop processes `screenshot` lines. | The same. The server drops these lines. | Kept | [06](06-device-channel.md) §4 |
| Game launch; relaunch after a crash | Desktop. The relaunch writes an event row over RPC. | Desktop. The row is sent as a line in the device stream. | Kept | [06](06-device-channel.md) §6 |
| TOTP login | Session token for RPC, the stream and the agent socket. | The same token for RPC and the two new channels. | Kept | [04](04-sync-channel.md) §8 |
| Several servers on the desktop | One connection at a time, chosen in the switcher. | The same. Each server has its own outbox, stream and cursor on the device. | Was missing | [06](06-device-channel.md) §5.6 |
| Reuses your existing database | Upstream's tables. | Upstream's tables, unchanged. Fork tables are added beside them. | Kept | [07](07-database-worker.md) §7 |
| Database safety copies at start | Taken before `serve` opens the database. | The same. The worker opens the database after the copy. | Kept | [07](07-database-worker.md) §2 |
| Local read-only API | Reads the database on the server's only thread. | Reads through the gateway, off that thread. | Kept | [07](07-database-worker.md) §4 |
| User cache; world and avatar cache | Filled from every VRChat answer that passes through the server. | The same. | Kept | [05](05-commit-gate.md) §5 |
| Seen-avatars index | Filled by a wrapper on the server's `addAvatarToDatabase`, from whichever write passes the filter. | Filled by the same wrapper, from the server's own write. | Kept | |
| Game log as a second notification source | The desktop processes notification lines from its log and writes over RPC. | The lines travel in the device stream and the server stores them. The desktop still raises the alert. | Better | [06](06-device-channel.md) §4 |
| Persistent invite notifications | The desktop raises them from relayed VRChat frames, in `handleNotification`. | The desktop raises them in the same function, from the sync channel. | Kept | [05](05-commit-gate.md) §7 |
| Temporary auto-accept | Kept per app; only the app that turned it on answers. Survives an app restart or update, not a system restart. | The server keeps the list and answers. Clients show and change it. How long it lasts is decision D4. | Changed | [05](05-commit-gate.md) §7 |
| Current Instance view | The desktop publishes the snapshot through a setting. | The server publishes it. Clients apply it as now. | Kept | [06](06-device-channel.md) §9 |
| Server status indicator | Connection state. | Connection state, plus the health the sync channel reports. | Kept | [04](04-sync-channel.md) §9 |
| Fork update checker; web bundle self-update | Unaffected. A client-only PATCH release keeps the protocol number, so an updated bundle still connects. | The same. | Kept | [04](04-sync-channel.md) §5 |
| Desktop self-updater, release builds, Windows and Linux native support, Start with SteamVR, tray and dot colours, friend status in the sidebar, DeepL, avatar performance tab, changelog | Not touched by this plan. | The same. | Kept | |

## 2. Upstream behaviour the plan moves

| Behaviour | Today | After | Status | Where |
|---|---|---|---|---|
| Friend feed: online, offline, location, status, avatar, bio | The server and every client write; a filter guesses which rows repeat. | The server writes once; clients receive the rows. | Better | [05](05-commit-gate.md) |
| Friend log: added, removed, name changes, requests | The server and clients write. | The server writes, applying the fork's friend-request import rule. | Kept | [appendix A](appendix-a-database-methods.md) |
| Notifications list | Every process writes; the VRChat id keeps the row single. | The server writes; clients receive the row. | Kept | [05](05-commit-gate.md) §7 |
| Auto-accept and auto-decline (upstream settings) | Each process can send the reply. | The server sends it once, and clients show its toast. | Better | [05](05-commit-gate.md) §7 |
| Auto Change Status | Does not work: the server does not know the game is running. | Works from phase 4. | Better | [06](06-device-channel.md) §5.1 |
| Game Log page in a browser | New rows appear after a re-query. | Live. | Better | [05](05-commit-gate.md) §3 |
| Current instance players, video links, now playing | The desktop works them out from its log. | The same on the desktop; the server works them out too and stores the rows. | Kept | [06](06-device-channel.md) §4 |
| "Left" rows when the game closes | Built from the desktop's memory and clock; lost if that write fails. | Built by the server from its session, at the device's time. | Better | [06](06-device-channel.md) §5 |
| Crash detection | Desktop. The server's copy is never triggered. | Desktop. The server answers "closed cleanly", so its copy stays inert once it knows the game state. | Kept | [06](06-device-channel.md) §7 |
| Auto-launch apps with VRChat | Desktop. | Desktop. | Kept | |
| Desktop notifications, text to speech | Desktop. Under some settings the server throws when it tries one. | Desktop. The server cannot throw. | Better | [06](06-device-channel.md) §8 |
| Wrist feed | The server and the desktop both send it. | The desktop sends it. | Better | [01](01-problems.md) §5 |
| Settings shared across devices | Each client caches them; a stale cache can overwrite a newer value. | A snapshot plus change messages. | Better | [05](05-commit-gate.md) §8 |
| Refresh button | Adds feed rows and a burst of alerts. | Does neither. | Better | [01](01-problems.md) |
| Opening a `vrcx://` link in the desktop | Desktop. The server's replay to a reconnecting desktop can consume the pending command. | Desktop only. | Better | [01](01-problems.md) §5 |
| Heavy pages (dashboards, long searches) | Can stall the server for seconds. | Run off the server's main thread. | Better | [07](07-database-worker.md) |

## 3. How the check was done

- The fork's features are the bullets of the README's "What this fork adds".
- For the agent channel, every native call that upstream's loop and stores make on the server was traced to what it does on the desktop today. The settings backup was the only one doing real work that the plan had not moved.
- Statements were checked by reading the code. Nothing was run.
- After phase 4 the native-answers test ([06](06-device-channel.md) §7) catches a native call upstream adds later. It does not tell whether the call does real work on the desktop. That is decided at the sync where the test fails.
