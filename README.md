<div align="center">

# <img src="https://raw.githubusercontent.com/vrcx-team/VRCX/master/images/VRCX.ico" width="64" height="64"> </img> VRCX-Headless

[![GitHub release](https://img.shields.io/github/release/WentTheFox/VRCX-Headless.svg)](https://github.com/WentTheFox/VRCX-Headless/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/WentTheFox/VRCX-Headless/total?color=6451f1)](https://github.com/WentTheFox/VRCX-Headless/releases/latest)
[![CI](https://github.com/WentTheFox/VRCX-Headless/actions/workflows/ci.yaml/badge.svg)](https://github.com/WentTheFox/VRCX-Headless/actions/workflows/ci.yaml)

</div>

**VRCX-Headless** is a set of patches on top of [VRCX](https://github.com/vrcx-team/VRCX) (plus some additional code) that splits the business logic from the desktop client into a separate headless server. The server owns `VRCX.sqlite3` and the VRChat API connection; the client is the same Vue app VRCX has always shipped, running either in the desktop shell or a browser, so you can see the same data in sync across several devices instead of one machine holding the only copy.

- **Server setup, Docker images and CLI reference → [`server/README.md`](./server/README.md)** (multi-arch, runs on a Raspberry Pi)
- **Building and running the Electron desktop client → [`client-desktop/README.md`](./client-desktop/README.md)**
- **Home Assistant integration, installed through HACS → [Home Assistant](#home-assistant)**
- **Architecture, fork invariants and the upstream merge procedure → [`AGENTS.md`](./AGENTS.md)**

## What this fork adds

Everything here is on top of upstream VRCX, which keeps working as before. This lists new user-facing features only, not fixes for things the fork itself broke or upstream behaviour it preserved; the technical details live in [`AGENTS.md`](./AGENTS.md) and [`patches/README.md`](./patches/README.md).

### Architecture

- **Headless server** (Node, Docker, multi-arch incl. Raspberry Pi). It owns the VRChat login, the pipeline WebSocket, the polling loop and `VRCX.sqlite3`, and is the only writer of the database. One instance runs 24/7, so nothing is missed while your PC is off.
- **Browser client** (`PLATFORM=web`): the same Vue UI, served from any device, kept in sync with the server over one event stream that resumes after a short disconnect without reloading. Settings are shared across devices: a change made on one applies live on the others and on the server, and only a theme, language or font change asks for a reload. Two devices editing the same list (auto-accept groups, feed filters) cannot silently overwrite each other's change. What one device fetches from VRChat (a profile, a group, notifications) reaches the others too, and when the server reconnects to VRChat the changes it catches up on arrive without a burst of alerts. The Feed and Game Log update live in every client, and each event is stored once, by the server.
- **Quiet catch-up after a server restart or a long disconnect**: a client rebuilds what it shows while staying signed in, without a burst of old notifications or error toasts. A desktop with the game running keeps its current instance and player list.
- **Phone layout in the browser client** ([how it works](docs/phone-layout.md)): below 768 px the app shows one panel at a time, with a bottom tab bar for the Feed, your friends, notifications, search and the full menu, which shows the same unread dots as the desktop menu. Profiles and other large dialogs fill the screen, and the back gesture closes them a level at a time. Toolbars, filters and search boxes wrap onto more lines instead of running off the screen, and Favourites shows its groups above the favourites. Pinch zoom works, the sign-in page fits a small screen and it can be added to the home screen as an app (over HTTPS). It changes nothing on a desktop and never changes the layout your desktop saved.
- **Electron desktop client** for Linux and Windows. By default it is upstream's desktop app (local database, local VRChat login). Headless mode, where it connects to your server instead, is opt-in. A .NET sidecar provides the machine-local parts either way: game log tailing, VR overlay, Discord Rich Presence, registry access, screenshots and game launch. The CefSharp client is gone.
- **Opt-in headless mode with a one-time transfer.** In the desktop client's status bar, "Local" offers to move your local database to a server (it replaces what that server has, after a backup there) or to join a server that already has your data. The server keeps its own login secrets and resumes your VRChat session from the imported cookies. Switching back is not built yet.
- **Saved VRChat passwords stay on the server**; clients log in with a placeholder the server completes.
- **TOTP login** for the server, with first-time enrollment from the browser or CLI.
- **Optional single sign-on** (OpenID Connect, built for passkey-only providers like Pocket ID) that replaces the code login when `VRCX_OIDC_*` is set: a link in the browser, a device login in the desktop app. Details in [`server/README.md`](./server/README.md).
- **Multiple servers** on the desktop client: a server switcher, a remembered default and a setup screen.
- **Desktop and server versions kept in step**: a desktop app older than its server updates itself; one newer than its server (after a server rollback, say) says so and sends it nothing until the matching version is installed. The desktop follows the server's events over the same resumable stream as the browser.
- **Changes you make survive a dropped connection**: they are retried and applied once, and if the server cannot confirm a change you are told, then told again once it is back whether it was saved. One case stays unknown: a change the server was passing on to VRChat when it stopped, which you are told it cannot confirm.
- **Reuses your existing database.** The server runs upstream's own data layer unchanged, so a desktop VRCX `VRCX.sqlite3` can be moved over (see [`server/README.md`](./server/README.md)).

### Server features

- **Local read-only API (optional, off by default).** Let your own tools (a stream overlay, a Discord bot, a personal site) read your VRChat data straight from the server's local cache, without needing a VRChat login of their own. Enable it with `VRCX_API_ENABLED=1`; until then it doesn't exist, and `/api/v1/*` returns 404.
  - Scoped, expiring API keys (`profile:read`, `playtime:read`, `users:read`, `friends:read`, `notes:read`, `presence:read`), shown once and revocable instantly.
  - Endpoints for your profile, time spent together (single and batch), user lookups, your friends list, notes and Discord ids, with an OpenAPI spec at `/api/v1/openapi.json`.
  - Strictly read-only. Keys can't reach the web client, the RPC channel or key management, and the API can optionally run on its own separate port so none of that is exposed.
  - Key management page, embedded in the web and desktop status bar. See [`docs/external-api.md`](./docs/external-api.md).
- **[Home Assistant integration](#home-assistant)**: the world and instance you are in, how many are there, and your avatar and status, as entities that update as they change.
- **Persistent user cache.** Every user VRChat returns to the server (single lookups, friends list, searches) is stored, and the app reads it back instead of asking VRChat again for anyone it has already seen. Set `VRCX_USER_CACHE_TTL` (seconds, default 7 days) to change how long a stored user is trusted.
- **World, avatar and group cache, for entities that disappear.** Every world, avatar and group VRChat returns is stored. Lookups within `VRCX_ENTITY_CACHE_FRESH_TTL` (seconds, default 60) are answered from the cache; explicit refreshes still ask VRChat. When VRChat later reports one deleted or private, the app shows the last data it saw instead, so deleted favourites keep their name, author and thumbnail, and its dialog says it is no longer on VRChat and whether it is a saved copy or one rebuilt from the logs. After login the cache is also filled from what the database already holds (game log, friends' locations, notifications, the desktop app's old cache).
- **A health page** (`/api/health`) shows event-loop delay, connected clients and how far behind each is, the database queue, and the connected desktops with the game seat and each one's session.
- **Server CLI** for logging in, inspecting and querying the database, running migrations and maintenance tasks, and starting the server. See [Commands in `server/README.md`](./server/README.md#commands).
- **Seen-avatars index** (`seen_avatars`), shown on a user's Avatars tab ahead of the external avatar database.
- **avtrDB lookups** done server-side with a compliant User-Agent (`AVTRDB_CONTACT`), with readable errors when the provider blocks a request.
- **Game log as a second notification source**, so notifications still arrive when the VRChat pipeline is down.
- **Game-log data survives a server or client restart**: the server stores the game log from the desktop's VRChat log, and the desktop keeps what the server has not stored yet and re-reads VRChat's log after any gap, so each line is stored once, whichever side restarted.
- **Live Game Log in the browser**: every row the server stores appears at once in the Game Log of every connected client.
- **Auto Change Status works with the headless server**: the desktop reports when the game runs, so the server follows your current instance and can change your status as it empties and fills.
- **Automatic VRChat settings backup**, taken by the desktop that has VRChat's settings, stored on the server and shared.
- **Automatic database safety backups**: before `serve` opens `VRCX.sqlite3` and runs migrations, it writes a gzip-compressed copy to `backups/` next to the database and keeps the newest few (`VRCX_DB_BACKUPS`, default 5, `0` disables). The HTTP listener comes up first and holds requests until the database is ready, so a restart does not refuse connections during the copy.
- **Fork update checker**: Settings shows the upstream VRCX version the fork is based on, and the server operator can set the repository to update from (`VRCX_UPDATE_REPO`).
- **Browser requests checked for origin**: the server refuses a browser's state-changing request that does not come from its own pages. Over HTTPS or on `localhost`, browsers need no setting behind a reverse proxy. Over plain HTTP at another address (a LAN IP, say) the server checks `Origin` instead, so behind a plain-HTTP proxy that rewrites `Host`, set `VRCX_PUBLIC_ORIGIN` to the public URL (see [Behind a reverse proxy](./server/README.md#behind-a-reverse-proxy)).
- **Web client auto-updates**: a running server installs a newer PATCH release's browser bundle by itself (SHA-256 verified, no restart or redeploy), so browser users get UI fixes without pulling a new image. `VRCX_WEB_BUNDLE_UPDATE=0` opts out.

### Desktop client features

- **Self-updater** for Windows (installer) and Linux (AppImage) with hash verification and a startup splash, driven by this fork's GitHub releases.
- **Cross-platform release pipeline**: Windows (x64/arm64) and Linux (x64/arm64) builds, plus Docker images, tagged `<vrcx-date>.<minor>.<patch>`.
- **Arch Linux package** of the desktop client, `vrcx-headless`, for x86_64 and aarch64, from the [pacman.went.tf](https://github.com/WentTheFox/pacman-repo#use-it) repository. It uses the system .NET runtime, and pacman updates it instead of the built-in updater.
- **Winget package** of the Windows desktop client, `WentTheFox.VRCX-Headless` (`winget install WentTheFox.VRCX-Headless`), updated from the release assets.
- **Windows support in the Electron client**: game launch, native registry backup/restore, clipboard, "open folder", open-instance-in-running-VRChat, auto-launch of helper apps with VRChat, and a SteamVR VR overlay.
- **Linux support**: autostart `.desktop` entry, open instances in a running VRChat under Wine/Proton, VR overlay via OpenGL, Steam path autodetection.
- **Start with SteamVR** option.
- **Per-device setting overrides**: a setting shared across your devices can be overridden on one device only, kept on that device and falling back to the shared value if it goes stale. "Start at startup" is the first.
- **Persistent alarm notifications** in the desktop app: with Repeat Alarm on, every Notification Alarm also shows a system notification that stays until dismissed.
- **Customizable tray and in-app notification dot colors** per notification type.
- **Temporary auto-accept for specific friends** (Auto Change Status dialog): pick friends whose invite requests are accepted automatically, for example in case you fall asleep. It's off by default. With a VRCX server the server keeps the list and answers the requests, so it keeps working with every app closed, and it switches itself off after the hours you set (12 by default); a list that was on before you upgraded must be turned on again. In a desktop app in local mode it survives an app restart or update, but not a system restart.

### UI and behaviour changes

- **Current Instance view** (Tools, optionally added to the sidebar): everyone in your current instance, shown on any connected device. The server keeps it from your desktop's game log, so other devices show it, but it updates only while the desktop app is running: with the app closed they show what it last sent, and it catches up when the app reopens. People who leave stay listed, faded, after everyone still there, with the time they spent in the instance. After the game closes it keeps showing the last instance you were in, with every timer frozen.
- Headless server status indicator in the status bar, with a server switcher, a **Log out** that keeps the server saved so you can sign in to it again, a **Sign in** entry for a server you logged out of, and which desktop's game the server follows, with a **Release seat** button in the desktop app.
- **The instance you opened is marked** in the world dialog's instance list (from a Feed row, say), and stays listed even when closed or age-gated instances are hidden.
- Option to show a friend's status instead of "Private" in the sidebar.
- DeepL as a third bio translation provider.
- **Activity counts whole sessions**: the Activity heatmap and the overlap with a friend no longer stop counting a session after 8 hours when its end was seen (sessions whose end had to be guessed still count at most 8 hours).
- **Avatar performance breakdown**: a Performance tab in the avatar dialog lists every ranked stat (triangles, texture memory, PhysBones, meshes, …) per platform with its rank and the limit for the next-better rank, and highlights the stats that set the avatar's overall rating.
- **Built-in changelog**: the Change Log dialog shows this fork's own `CHANGELOG.md` (one section per release, split into changes that need a server redeploy and client-only ones, each entry a merged PR with its author) together with upstream VRCX's release notes for the version the fork is based on, in one list, newest first. When either has a release your account hasn't seen yet, the dialog opens by itself on start with just those, like upstream VRCX's own changelog.
- **Toast history**: a Toasts tab in the Notification Center keeps every pop-up message the client has shown since it started, so a toast that disappeared before you read it can still be looked up. It is kept in memory only, so a reload or restart clears it.
- **What the server did for you shows everywhere**: every connected app shows the server's automatic invite, automatic decline, automatic status change and old-print clean-up as a toast, and the new inventory bundles and free store items its checks find in their dialogs. Only the server deletes old prints.

### Home Assistant

This repository is also a [HACS](https://www.hacs.xyz/) integration. It shows where you are in VRChat in Home Assistant, pushed by your server as it changes, so it works with the desktop app closed.

| Entity                                                     | What it shows                                                                                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binary_sensor.vrchat_in_world`                            | On while you are in any world                                                                                                                               |
| `sensor.vrchat_world`                                      | The world's name; its id, author, description, capacity and picture addresses as attributes                                                                 |
| `sensor.vrchat_instance_type`                              | Public, Friends+, Invite, …; the instance id, full location and group id as attributes                                                                      |
| `sensor.vrchat_region`                                     | The instance's region                                                                                                                                       |
| `sensor.vrchat_players`                                    | Players in the instance. Live while the desktop app runs with your game, otherwise VRChat's count from when you arrived (the `source` attribute says which) |
| `sensor.vrchat_in_world_since`                             | When you arrived                                                                                                                                            |
| `sensor.vrchat_status`, `sensor.vrchat_status_text`        | Your status and custom status text                                                                                                                          |
| `sensor.vrchat_avatar`                                     | The name of the avatar you wear; its id and picture addresses as attributes                                                                                 |
| `select.vrchat_status`, `text.vrchat_status_text`          | Change your status and status text. Needs a key with `status:write`                                                                                         |
| `image.vrchat_world_image`, `image.vrchat_profile_picture` | The world's and your profile's pictures                                                                                                                     |

**On the server**

1. Set `VRCX_API_ENABLED=1` and restart it.
2. Open `/admin/api-keys` on the server and create a key with the `presence:read` scope, and `status:write` to change your status from Home Assistant.

**In Home Assistant** (2026.3 or later, with [HACS](https://www.hacs.xyz/docs/use/))

1. In HACS, open the menu (⋮) → **Custom repositories**, add `https://github.com/WentTheFox/VRCX-Headless` with the type **Integration**.
2. Find **VRCX-Headless** in HACS, download it and restart Home Assistant.
3. **Settings → Devices & services → Add integration → VRCX-Headless**, and enter the server's address and the key. Turn certificate verification off only for a self-signed certificate.

The address can be the main server or the API-only listener (`VRCX_PUBLIC_API_PORT`). Behind a reverse proxy, the proxy must pass `/api/v1/presence/stream` through without buffering it.

Anyone who can see these entities can see where you are, private instances included. No other players' names or ids are sent.

A condition for "I am at home and in one particular world":

```yaml
conditions:
  - condition: state
    entity_id: person.owner
    state: home
  - condition: template
    value_template: "{{ state_attr('sensor.vrchat_world', 'world_id') == 'wrld_…' }}"
```

To work on the integration, on Linux or WSL with Python 3.14:

```bash
pip install -r tests/home_assistant/requirements.txt
ruff check && ruff format --check
pytest --cov
```

### Building from source

Upstream VRCX is the `vrcx/` submodule, pinned to the release the fork is based on; the fork's edits to it are labelled patches in [`patches/`](patches/README.md), which `vrcx:apply` puts on top of it in `vrcx-patched/`:

```bash
git clone --recursive https://github.com/WentTheFox/VRCX-Headless.git
cd VRCX-Headless
pnpm run vrcx:apply              # upstream + the fork's patches and files, in vrcx-patched/
pnpm install --frozen-lockfile
```

The `--recursive` matters: without it `vrcx/` is an empty folder and nothing builds or runs. If you already cloned without it, run `git submodule update --init` first. GitHub's "Download ZIP" and the source archives of a release do not contain the submodule either, so use `git clone`.

Git hooks rebuild `vrcx-patched/` after later pulls. The server: [`server/README.md`](server/README.md). The desktop client: [`client-desktop/README.md`](client-desktop/README.md). Contributing and the day-to-day workflow: [`docs/development.md`](docs/development.md); the design rules: [`AGENTS.md`](AGENTS.md).

## About VRCX itself

The feature tour, install steps, FAQ and Terms of Service notes for the desktop app are upstream's, and live in [VRCX's own README](https://github.com/vrcx-team/VRCX#readme) and [wiki](https://github.com/vrcx-team/VRCX/wiki), so they stay current without being copied here. The same copy is in `vrcx/README.md` once the submodule is checked out.

VRCX-Headless is not endorsed by VRChat and does not reflect the views or opinions of VRChat or anyone officially involved in producing or managing VRChat properties. VRChat and all associated properties are trademarks or registered trademarks of VRChat Inc. VRChat © VRChat Inc.
