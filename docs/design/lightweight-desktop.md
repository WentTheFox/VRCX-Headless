# Lightweight desktop client

Status: implemented. The native VR overlay (Phase 3), the headless Node agent (Phase 1), the
loopback UI bridge (Phase 2), the no-tab state host and packaging (Phase 4), and the release
alongside Electron (Phase 5) are built. How they work lives in
[desktop agent](../architecture/desktop-agent.md) and the rest of
[`docs/architecture/`](../architecture/README.md); the reasons in
[`docs/decisions/`](../decisions/README.md).

## Goal

Make the desktop client's footprint (resident memory, CPU, disk) as small as possible on Windows
and Linux (CachyOS/Arch first-class, other distributions usable), while keeping functionality as
close to today's Electron desktop client as possible and keeping changes to upstream files to a
minimum.

The driving constraints:

- **Parity first.** Every desktop feature stays, including VR overlay, game-log device channel,
  Discord presence, registry backup, game launch, screenshots, clipboard, auto-launch and local
  mode unless explicitly cut.
- **Upstream merge boundary.** Upstream `src/**` and `Dotnet/**` stay unmodified except through
  existing patches. New fork code lives in fork directories or `overlay/`. Data contracts already
  owned by upstream (`AppApi.ExecuteVrOverlayFunction`, `window.interopApi`, `window.vrcxDesktopAgent`,
  `window.electron`) are reused rather than changed.
- **Both Windows and Linux** are supported, with Linux treated as a first-class target.

## Architecture

The lightweight desktop splits today's Electron desktop into two fork-owned pieces and keeps the
browser as the UI renderer:

### Native agent (headless process)

A long-running process with no window, started with the OS/SteamVR or by a command. It replaces the
Electron main process and hosts everything that must work without a UI tab open:

- The device channel: `LogWatcher` -> `client-desktop/device/reader.ts` -> outbox -> sender, device
  bearer session, TOTP/OIDC pairing, custom CA trust.
- The native `.NET` stack currently loaded in the Electron main process through `node-api-dotnet`:
  `AppApiElectron`, `LogWatcher`, `Discord`, `SystemMonitorElectron`, `AppApiVrElectron`, registry,
  folders, game launch, screenshots, clipboard, `VRCXStorage` (`VRCX.json`).
- Desktop-only outputs that currently run in the renderer's update loop: Discord presence, automatic
  VRChat settings backup, and the VR overlay's state feed.
- The agent's own updater, autostart registration, tray/notifications (if kept), and the loopback
  bridge described below.

**Runtime choice (open):** a Node agent with in-process `.NET` via `node-api-dotnet` reuses the
existing TypeScript device channel, outbox, `serverConnection.js` pieces, `shared/link` and tests
almost unchanged; a pure `.NET` agent is smaller in RAM but ports the device channel/outbox/sender
and cannot host a local `serve` without Node anyway. Start with the Node agent to prove the flow and
measure; revisit if the extra resident footprint matters.

**State host (open):** the overlay payloads (`lastLocationUpdate`, `wristFeedUpdate`,
`nowPlayingUpdate`, `playNoty`, etc.), Discord presence, and auto-backup are produced today by the
renderer's Pinia store graph. With no UI tab open, the agent must host that state. The recommended
route is a headless client store graph in the Node agent (same technique the server and
`server/test/harness/client-aliases.ts` use), connected to the server and calling
`AppApi.ExecuteVrOverlayFunction` on the in-process `.NET` queue as the renderer does. A pure `.NET`
fallback would require the server or C# to compute those payloads and couples the fork to more
upstream store logic.

### Browser UI through a loopback bridge

The existing desktop renderer bundle (`PLATFORM=linux`, built from upstream `src/**` plus
`client-desktop/**` and `overlay/**`) is served by the agent on `http://127.0.0.1:<port>` and opened
in the user's browser (optionally as an installed app/PWA window). The agent injects a small
preload-equivalent script that implements the same three globals the Electron preload exposes:

- `window.interopApi`
- `window.electron`
- `window.vrcxDesktopAgent`

over same-origin HTTP + WebSocket. The desktop renderer and `client-desktop/shims/**` stay unchanged;
the browser never needs a server cookie, CORS or custom certificate because all server RPC/sync and
device traffic continues through the agent. Setup/splash/transfer pages can be served the same way.
A new shell/build mode is not introduced.

`vrcx://` protocol registration stays with the agent, but only for one-way actions: deep links
(`launch-command`), waking/launching the agent, and opening the browser UI. UI <-> agent calls use the
loopback bridge because a protocol handler requires a user gesture, cannot return a response, and has
no reliable failure signal. The web client at a remote server origin is a separate, optional path;
probing localhost from a remote origin hits mixed-content/Local Network Access rules, so the
agent-served local origin is the default.

### Native .NET VR overlay

The Electron client's old VR overlay was an offscreen `BrowserWindow` loading `vr.html` at 48 fps and
handing 6 MB frames to `.NET` through shared memory or a mailbox. That path has been removed; both
Electron and the lightweight agent use the native SkiaSharp renderer below, and `.NET`'s existing
SteamVR/OpenVR upload code (`VRCXVRElectron.cs`, `GLContext*`, OpenVR) is reused directly.

The native overlay keeps the existing SteamVR/OpenVR side and replaces the HTML renderer with a
SkiaSharp renderer inside `.NET`:

- **Same data contract.** Upstream data producers are untouched: `src/stores/vr.js` and the other
  stores still call `AppApi.ExecuteVrOverlayFunction(name, json)`. The `.NET` overlay consumes the
  same queue events (`configUpdate`, `updateOnlineFriendCount`, `nowPlayingUpdate`,
  `lastLocationUpdate`, `wristFeedUpdate`, `playNoty`, `notyClear`, `addEntryHudFeed`,
  `updateHudFeedTag`, `updateHudTimeout`, `setDatetimeFormat`, `setAppLanguage`, stats loop) in
  C#. `window.$vr` disappears with the HTML page.
- **Rendering.** Two bitmap surfaces replace the HTML pages: the 512x512 wrist panel and the
  1024x1024 HMD panel, drawn with `SkiaSharp` (`SKCanvas`), which is already a `.NET` dependency for
  `ImageProcessing.cs`. The existing SteamVR texture upload/crop/flip path is reused. Frames are
  produced directly in process instead of through shared memory, and redrawn only when state or
  timers change instead of on a 48 fps offscreen Chromium window.
- **State and layout.** The port covers the state machine of `src/vr/Vr.vue`: configuration, wrist
  feed (all entry types, icons, flags, location formatting, trimming), devices/batteries, now
  playing + progress bar/marquee, timers/stats, HMD notifications (themes, positions, timeouts,
  opacity, images, rich text), Photon HUD feed (entries, combos, timeouts), timeout HUD and the
  progress pie circle. Assets (fonts, icons, status/flags/emoji images), translations and locale
  date/time formatting are bundled with the agent.
- **No upstream edits.** `src/vr/Vr.vue`, `src/vr/vr.html`, `vrcx/src/vr/vr.css` and
  `src/stores/vr.js` stay upstream-owned and unbuilt for the native path; new C# lives in
  fork-owned `overlay/Dotnet/Overlay/Native/` (copied into `vrcx/Dotnet/` by `vrcx:apply`). Upstream
  changes to the overlay sources no longer apply automatically: the AGENTS.md 6.2 sync checklist
  checks `src/vr/`, `src/stores/vr.js`, the `playNoty` dispatch, the overlay styles and every
  `AppApi.ExecuteVrOverlayFunction` caller, and requires porting changed layouts, styles, feed
  types, notification cases, payload fields, assets, locale strings and new overlay functions into
  the native state/renderer and their tests.
- **Resolved parity cut: `customvr.js` is not executed.** The upstream overlay injected
  `customvr.js` into the `vr.html` DOM against `window.$vr`; the native renderer has no DOM or JS
  engine, so arbitrary user scripts are deliberately unsupported. The built-in feed, device,
  notification, HUD, theme and localization settings give the equivalent customization surface;
  the `customInfo` slot stays available internally for future native providers but no
  `customvr.js` parser is attempted (a declared subset of arbitrary JS would still need an engine).
- **Where it lands first.** The native overlay can be wired into today's Electron client before the
  lightweight shell exists: the offscreen window, frame shared memory/mailbox and `vr.html` loading
  are removed from the Electron path, and both builds use the same native renderer. This removes one
  Chromium renderer and the 48 fps frame copies while the overlay is active, and deletes Electron
  overlay plumbing before the agent work depends on it.
- **Testing.** Golden/state unit tests in `tests/dotnet/VRCX.Tests` for event payloads, feed
  trimming, notification/hud timers, combo/tag updates and layout bitmaps. During the port,
  `vr.html` rendered in a test browser can provide reference images for identical payloads; once
  removed, native golden bitmaps are the reference.

## Footprint expectations

These are rough targets to be replaced by measurements from Phase 0:

- **Idle / tray, no UI open:** Electron currently keeps main + renderer + GPU + in-process `.NET`
  alive (several hundred MB). The lightweight model leaves only the agent (plus the local server in
  local mode), plausibly around 60-150 MB for the Node agent, lower for a pure `.NET` agent.
- **UI open:** a browser tab renderer is comparable to Electron's renderer (Chromium on Windows;
  varies by browser on Linux); saving is mostly Electron main/GPU duplication.
- **Overlay active in VR:** removing the offscreen Chromium renderer and 48 fps frame copying drops
  a renderer process to a Skia bitmap inside the already-running `.NET` process, with redraws only
  on changes.
- **Disk:** no Electron/Chromium bundle (roughly 150-250 MB), while `.NET` runtime remains; local
  mode adds Node for a bundled `serve` if it is included.

## Work plan

### Phase 0: baseline (measured where available)

Measure on Windows and CachyOS: RSS per process idle-to-tray and with UI open, overlay-active RSS
and CPU, and install size. On the Linux development host (2026-12-16, packaged tree without a
bundled runtime and with no server paired, state host off): the staged tree is about 218 MiB
uncompressed (~130 MiB of Node modules + 41 MiB .NET assembly + 29 MiB renderer), and the running
agent process measured ~232 MiB RSS including the in-process .NET/OpenVR/Skia assemblies. The
Electron client keeps main + renderer + GPU + `.NET` alive; the lightweight agent removes the
Chromium processes and the overlay renderer. Windows/CachyOS measurements with a paired server and
active VR overlay remain a follow-up using the packaged artifacts; the numbers above replace the
rough guesses for the Linux layout.

### Phase 1: headless agent (done)

Prove the headless Node process with in-process `.NET` loading: device channel (`LogWatcher` ->
reader -> outbox -> sender), bearer session/CA, `VRCXStorage`, native `AppApi`. Refactor
Electron-coupled parts of `overlay/src-electron/*` and `client-desktop/device/*` behind transport
seams. Measure RSS and disk.

Built so far: `client-desktop/agent/` loads the `.NET` backend, refreshes the default server
session, honours the imported custom CA and runs the real device channel over shared transport
modules (`overlay/src-electron/desktopDeviceAgent.js`, `serverList.js`, `serverHttp.js`), with
`pnpm run agent`. Remaining: measure RSS/disk on both OSes, and carry the remaining Electron-coupled
server/sync functions behind the same seams as the UI bridge and state host need them.

### Phase 2: loopback UI bridge (done)

Built: `client-desktop/agent/bridge.ts` serves the existing desktop renderer bundle, setup page
and assets on `127.0.0.1:<port>` with `bridge-preload.ts` injected over same-origin HTTP +
WebSocket. Token/cookie exchange, loopback `Host` check, foreign `Origin` refusal, WebSocket
`Origin` check and server-token isolation are covered in `agent-bridge.test.ts`; the preload maps
native interop, RPC, sync relay, device routes, setup/login/multi-server/CA methods. `vrcx://`
deep links and repeat launches go through the desktop/URI handler and the single-instance control
record (`client-desktop/agent/control.ts`).

### Phase 3: native `.NET` VR overlay (done)

Can run in parallel with Phases 1-2 and ship into Electron first; the native renderer is now the
only overlay path in both Electron and the agent (see [desktop agent](../architecture/desktop-agent.md)
and the parity notes above):

1. C# overlay state machine consuming the `ExecuteVrOverlayFunction` queue; render placeholder/test
   frames directly into the texture upload path, bypassing shared memory/mailbox.
2. Port wrist overlay (feed entries, devices/batteries, now playing, stats/timers) with SkiaSharp
   and bitmap/state tests.
3. Port HMD overlay (notifications, Photon HUD feed, timeout HUD, progress pie), fonts, i18n,
   images/icons, locale formatting and animations; resolve `customvr.js`.
4. Feed overlay payloads from the headless state host when no UI tab is open.
5. Remove the offscreen window creation, `overlayShm.js`, frame sink/mailbox/shared memory paths and
   `vr.html` loading from the Electron path; keep `window.electron.updateVr` harmless so upstream
   `src/stores/vr.js` stays untouched.
6. Verify with reference renders and Windows/Linux (X11/Wayland) smoke tests.

### Phase 4: parity and packaging (done)

Built: `client-desktop/state-host/` runs upstream's real Pinia store graph in a Node child
process over the authenticated bridge, owning the VR overlay feed, Discord presence, automatic
settings backup/restore and native desktop notifications with no UI tab open; a browser tab detects
the hosted state host and does not duplicate those side effects. Alerts with no tab open use native
desktop notifications (`notify-send`, PowerShell, `osascript`) and logged toasts; in-page dialogs
need a page. Setup/auth/OIDC/TOTP, multi-server switching, custom CA import/removal/status and
server hot-switching are carried over in `server-session.ts`/`bridge-backend.ts`. Packaging:
`scripts/lightweight-package.mts` stages the agent plus `server-session.ts`'s Node modules, bundled
.NET runtime and renderer; `client-desktop/packaging/` has Linux install (`systemd` user unit,
desktop entry, `vrcx://` handler, login autostart) and Windows install (PowerShell script,
shortcuts, protocol handler, Run key). The lightweight build is headless-server-only; local mode
stays in Electron. Agent self-update is a package-manager/installer concern for now (`getCanSelfUpdate`
returns false and upstream's Electron updater is disabled).

### Phase 5: ship alongside Electron (done)

Built: `desktop-release.yaml` builds and attaches
`VRCX-Headless-Agent_<version>_<rid>.tar.gz` (Linux) and `.zip` (Windows) next to the Electron
AppImage/installer and web bundle, and `client-desktop.yaml` packages and smoke-tests the lightweight
agent on every client change. Electron remains shipped alongside the lightweight agent while parity
is verified and keeps local mode.

## Open decisions

1. Agent runtime: chosen for the first build: a Node agent with in-process `.NET` (decision
   [0020](../decisions/0020-node-desktop-agent.md)); revisit if measurements show the extra
   resident footprint matters.
2. Local mode: decided headless-server-only for the lightweight build; the Electron client remains
   for local mode (decision [0021](../decisions/0021-lightweight-agent-bridge-and-state-host.md)).
3. Alerts/sounds/TTS with no UI window open: decided the state host hosts overlay alerts, Discord
   presence and backup, and emits native desktop notifications; in-page toasts need an open tab.
4. `customvr.js` compatibility: decided to drop; the native overlay does not execute arbitrary
   script against `window.$vr` or a DOM. Revisit only if a real JS-engine requirement appears.
5. Browser UX: decided the agent's `127.0.0.1` origin UI is the default, opened in the user's
   browser via `vrcx://`/desktop launcher, with the browser tab and agent state host sharing one
   server session; Chromium and Firefox use standard same-origin HTTP/WebSocket.
6. Footprint numbers: Linux dev-host baseline recorded under Phase 0; Windows/CachyOS paired
   measurements remain a follow-up with the packaged release artifacts.
