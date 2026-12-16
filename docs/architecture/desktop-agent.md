# Desktop agent

The headless desktop agent is the lightweight desktop client's windowless process: it runs on the PC that has VRChat's game log and native capabilities, without Electron or a Chromium renderer. It owns the device channel, the native `.NET` stack, the loopback UI bridge and the no-tab state host ([lightweight desktop plan](../design/lightweight-desktop.md)).

## What runs

`pnpm run agent` (`client-desktop/agent/main.mts`) starts one Node process that:

- loads the same `.NET` backend Electron loads (`vrcx/build/Electron/<rid>/VRCX-Headless.cjs` through `node-api-dotnet`), calls `ProgramElectron.PreInit`/`Init` and `VRCXStorage.Load`, and initialises `AppApiElectron`, `Discord`, `LogWatcher`, `SystemMonitorElectron` and `AppApiVrElectron`. It deliberately does not initialise SQLite or WebApi: in headless mode the server owns both. `client-desktop/agent/native.ts` finds a bundled runtime at `vrcx/build/Electron/dotnet-runtime` as well as a system .NET install.
- reads the default server from `VRCX_Servers` (migrating the old `VRCX_ServerUrl`/`VRCX_ServerToken` keys) and refreshes its bearer session through `/api/session/refresh`, retrying a server that is not ready with the same back-off as Electron and ending at once when the server refuses the token. The rotated token is written back to `VRCX_Servers`. `client-desktop/agent/server-session.ts` holds the shared connection: stored server list, TOTP/OIDC pairing, multi-server switch/logout/sign-in, RPC, sync relay, health and update checks, and device routes.
- starts the real device channel (`startDeviceChannel` in `client-desktop/device/reader.ts`): the native `LogWatcher` -> reader -> outbox -> sender, with the same identity in `VRCXStorage`, the same append-only outbox under VRCX's data folder (`device-outbox/<server>/`) and the same `/api/device/*` bearer requests as the Electron desktop. It ticks the reader once a second and stops the channel cleanly on `SIGINT`/`SIGTERM`. Switching servers restarts the device channel against the new active server without restarting the process.
- serves the built desktop renderer through the loopback bridge and starts the state host child process. On a second launch, the single-instance control record (`<VRCX data>/agent-control.json`, mode 0600) lets the new process open the existing agent's UI and forward a `vrcx://` launch command instead of starting a duplicate agent.

The custom-CA certificate at `<VRCX data folder>/custom-ca.pem` is honoured the same way as in Electron: because Node reads `NODE_EXTRA_CA_CERTS` only at process start, `main.mts` re-runs itself once with the variable when the file exists and the environment lacks it (`client-desktop/agent/customCa.ts`). The setup page and Settings can import or remove it through the bridge; the agent relaunches (or systemd restarts it) to trust it.

## Loopback UI bridge (Phase 2)

`client-desktop/agent/bridge.ts` listens on `127.0.0.1` only (default port 38450, falling back to an ephemeral port if taken) and serves:

- `vrcx/build/html` (the `PLATFORM=linux` desktop renderer bundle), the setup page and assets, with the preload-equivalent script injected before the app's scripts.
- `/__agent/preload.js`: `client-desktop/agent/bridge-preload.ts`. It sets `LINUX=true`/`WINDOWS=false` and implements the same `window.interopApi`, `window.electron` and `window.vrcxDesktopAgent` surfaces as Electron's preload: native calls over `/__agent/invoke`, RPC and sync relay, setup/login/multi-server/CA methods, device outbox routes and desktop notifications. The server bearer token never reaches the page; all RPC, sync and device requests are made by the agent.
- `/__agent/invoke`, `/__agent/ws`, `/__agent/health` and `/__agent/launch`; the last two support the single-instance control record.

Security: the listener binds loopback only. The per-run token from the initial `?token=...` URL is exchanged for an `HttpOnly`, `SameSite=Strict` cookie and the page redirects to a clean URL. Every request needs that cookie or token, `Host` must be the loopback authority, a present `Origin` on state-changing requests must match the bridge origin, and every WebSocket upgrade requires the cookie and the bridge's own `Origin`. Foreign origins and missing cookies are refused. Native capabilities the page can request through the bridge are the same ones Electron's preload exposes: dialogs use a best-effort OS picker (`zenity`/`kdialog`, PowerShell, `osascript`), desktop notifications use `notify-send`/PowerShell/`osascript`, and clipboard uses the native `AppApi.GetClipboard`. Alerts/toasts with no UI tab open are shown by native desktop notifications; in-page toasts/dialogs are not available without a page, and the state host logs them.

`client-desktop/shims/install-globals.ts` notices `window.vrcxDesktopAgent.hostedDeviceChannel` and reads the agent's device reader (`LogWatcher` proxy) instead of starting a second reader over the same outbox. `client-desktop/shims/update-loop.ts` notices `headlessStateHost` and leaves Discord presence, automatic backup and the overlay feed to the state host so a browser tab does not emit duplicate side effects.

## No-tab state host (Phase 4)

`client-desktop/state-host/main.mts` runs upstream's real Pinia store graph in a small Node child process, started by `client-desktop/agent/state-host-process.ts`, with its own resolve hook (`state-host/register.mts`, `state-host/aliases.ts`; the same technique as the server and test harness). It has no page or Chromium renderer and talks to the agent only over the same authenticated bridge, so the agent remains the only `.NET` process and the only holder of the server bearer token. It loads the desktop client's real `installDesktopGlobals`/`mountHeadlessApp`, signs in through the server's proxied VRChat API as a client does, and drives `ExecuteVrOverlayFunction`, Discord presence, automatic VRChat settings backup/restore and native desktop notifications from the renderer's own code. It starts when the agent connects to a server, and restarts on a server switch or login; it is skipped when no server is paired. `server/test/client-desktop/state-host.integration.test.ts` verifies it against a real server and fake VRChat.

## Shared transport seams

The Electron main process and the agent use the same Electron-free modules under `overlay/src-electron/`, copied into `vrcx/src-electron/` by `vrcx:apply`:

- `serverHttp.js`: `fetchJson`, `describeFetchError` and `classifyRpcFailure`, so both processes report network and TLS failures the same way.
- `serverList.js`: read/write/migrate `VRCX_Servers`, default-server selection and upsert/default rules.
- `desktopDeviceAgent.js`: the active server's outbox file access and the `/api/device/*` requests, with `hello` naming the machine from the host. Electron's `serverConnection.js` registers its IPC handlers over this agent; the headless agent calls the same methods directly.

`client-desktop/device/*` stays the desktop end of the device protocol; `startDeviceChannel` accepts injectable `now`/`sleep` for tests and agent control. `client-desktop/agent/agent.ts` wires the shared device agent to the device channel.

## Packaging and release (Phases 4–5)

`pnpm run lightweight:package` (`scripts/lightweight-package.mts`) stages a self-contained directory `dist/lightweight/VRCX-Headless-Agent_<version>_<rid>/` with the fork source, built renderer, `.NET` backend/runtime, production Node modules, launchers, Linux desktop entry, systemd user unit and Windows install script. `client-desktop/packaging/` holds the install files:

- **Linux:** `install-linux.sh` installs under `~/.local/share/vrcx-agent`, adds `~/.local/bin/vrcx-agent`, the `vrcx://` desktop handler, login autostart, and enables `vrcx-agent.service` (a systemd user unit).
- **Windows:** `install-windows.ps1` installs under `%LOCALAPPDATA%\VRCX Agent`, Start Menu/Startup shortcuts, the `vrcx://` protocol handler, the `HKCU` Run entry and starts the hidden agent. It carries the same uninstall keys in its comments.

`client-desktop.yaml` packages and smoke-tests the lightweight agent alongside the Electron build; `desktop-release.yaml` attaches lightweight archives next to the Electron AppImage/installer and web bundle while parity is verified. The lightweight build is headless-server-only (no local mode); the Electron client stays available for local mode and as the parity fallback.

## Tests

- `server/test/client-desktop/agent.test.ts`: stored-session refresh, real reader/sender/outbox over a fake local HTTP server, custom-CA relaunch, native path helpers.
- `server/test/client-desktop/agent-bridge.test.ts`: bridge auth/token/cookie/Origin/WS checks, preload globals and invoke mapping, and the bridge backend over a fake server (native interop, RPC, sync relay, health/update, setup login, LogWatcher proxy, CA status, temp auto-accept).
- `server/test/client-desktop/state-host.integration.test.ts`: the state host child process against a real server/fake VRChat, proving the store graph signs in and feeds `ExecuteVrOverlayFunction` without a browser.
- `server/test/server-connection-device.test.ts` and `server/test/electron-sync-relay.test.ts`: the Electron side over the same shared modules.
