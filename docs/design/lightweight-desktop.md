# Lightweight desktop client

Status: partly built. The native VR overlay (Phase 3) is complete, and Phase 1's headless Node
agent runs the device channel, session refresh and native `.NET` loading without Electron
([desktop agent](../architecture/desktop-agent.md)). How the built parts work lives in
[`docs/architecture/`](../architecture/README.md) and the reasons in
[`docs/decisions/`](../decisions/README.md). The rest of the plan below is not built yet.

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

### Phase 0: baseline

Measure on Windows and CachyOS: RSS per process idle-to-tray and with UI open, overlay-active RSS
and CPU, and install size. Agree target numbers before optimising.

### Phase 1: headless agent (in progress)

Prove the headless Node process with in-process `.NET` loading: device channel (`LogWatcher` ->
reader -> outbox -> sender), bearer session/CA, `VRCXStorage`, native `AppApi`. Refactor
Electron-coupled parts of `overlay/src-electron/*` and `client-desktop/device/*` behind transport
seams. Measure RSS and disk.

Built so far: `client-desktop/agent/` loads the `.NET` backend, refreshes the default server
session, honours the imported custom CA and runs the real device channel over shared transport
modules (`overlay/src-electron/desktopDeviceAgent.js`, `serverList.js`, `serverHttp.js`), with
`pnpm run agent`. Remaining: measure RSS/disk on both OSes, and carry the remaining Electron-coupled
server/sync functions behind the same seams as the UI bridge and state host need them.

### Phase 2: loopback UI bridge

Agent serves the existing desktop renderer bundle on `127.0.0.1:<port>` with the preload-equivalent
script over same-origin HTTP + WebSocket. Verify the app loads, syncs, RPCs and calls a native
`AppApi` method; register `vrcx://` to launch/deep-link/open the UI; add token/origin security for
loopback (bind only loopback, per-run token, reject foreign origins, check WebSocket `Origin`, keep
server tokens in the agent).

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

### Phase 4: parity and packaging

Finish the headless state host for Discord presence, automatic settings backup and overlay feed;
decide notifications/alerts with no tab open; implement agent updater/autostart/tray as needed;
package for Windows (installer + startup) and Linux (CachyOS/Arch package + systemd user unit and
general distro usability); carry over custom CA handling, setup/auth flow, multi-server switching,
and the local-mode decision.

### Phase 5: ship alongside Electron

Release the lightweight build alongside the Electron desktop until parity is verified, then retire
Electron or keep it only for local mode if that remains necessary.

## Open decisions

1. Agent runtime: chosen for the first build: a Node agent with in-process `.NET` (decision
   [0020](../decisions/0020-node-desktop-agent.md)); revisit if measurements show the extra
   resident footprint matters.
2. Local mode on day one: lightweight build is headless-server-only first, or bundles local `serve`
   (Node) / runs it service-managed.
3. Alerts/sounds/TTS with no UI window open: require an open browser app window for them, or host
   alert logic in the agent.
4. `customvr.js` compatibility: decided to drop; the native overlay does not execute arbitrary
   script against `window.$vr` or a DOM. Revisit only if a real JS-engine requirement appears.
5. Browser UX: open the agent's `127.0.0.1` origin UI (recommended) and which browsers are first
   class (Chromium family and/or Firefox on Linux).
6. Exact target footprint numbers from Phase 0.
