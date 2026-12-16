# Desktop agent

The headless desktop agent is the lightweight desktop client's windowless process: it runs on the PC that has VRChat's game log and native capabilities, without Electron or a renderer. Phase 1 of the [lightweight desktop plan](../design/lightweight-desktop.md) runs the device channel there; the browser UI bridge and the no-tab state host are later phases.

## What runs today

`pnpm run agent` (`client-desktop/agent/main.mts`) starts one Node process that:

- loads the same `.NET` backend Electron loads (`vrcx/build/Electron/<rid>/VRCX-Headless.cjs` through `node-api-dotnet`), calls `ProgramElectron.PreInit`/`Init` and `VRCXStorage.Load`, and initialises `AppApiElectron`, `Discord`, `LogWatcher`, `SystemMonitorElectron` and `AppApiVrElectron`. It deliberately does not initialise SQLite or WebApi: in headless mode the server owns both. `client-desktop/agent/native.ts` holds the loader and the RID/assembly path rules; a bundled runtime folder can be passed as `dotnetRoot`.
- reads the default server from `VRCX_Servers` (migrating the old `VRCX_ServerUrl`/`VRCX_ServerToken` keys) and refreshes its bearer session through `/api/session/refresh`, retrying a server that is not ready with the same back-off as Electron and ending at once when the server refuses the token. The rotated token is written back to `VRCX_Servers`. `client-desktop/agent/session.ts` implements this on the shared server-list and HTTP helpers.
- starts the real device channel (`startDeviceChannel` in `client-desktop/device/reader.ts`): the native `LogWatcher` -> reader -> outbox -> sender, with the same identity in `VRCXStorage`, the same append-only outbox under VRCX's data folder (`device-outbox/<server>/`) and the same `/api/device/*` bearer requests as the Electron desktop.
- ticks the reader once a second (game state sampling and live log draining) and stops the channel cleanly on `SIGINT`/`SIGTERM`. There is no UI tab to drive the loop, so the agent owns it.

The custom-CA certificate at `<VRCX data folder>/custom-ca.pem` is honoured the same way as in Electron: because Node reads `NODE_EXTRA_CA_CERTS` only at process start, `main.mts` re-runs itself once with the variable when the file exists and the environment lacks it (`client-desktop/agent/customCa.ts`).

## Shared transport seams

The Electron main process and the agent use the same Electron-free modules under `overlay/src-electron/`, copied into `vrcx/src-electron/` by `vrcx:apply`:

- `serverHttp.js`: `fetchJson`, `describeFetchError` and `classifyRpcFailure`, so both processes report network and TLS failures the same way.
- `serverList.js`: read/write/migrate `VRCX_Servers`, default-server selection and upsert/default rules.
- `desktopDeviceAgent.js`: the active server's outbox file access and the `/api/device/*` requests, with `hello` naming the machine from the host. Electron's `serverConnection.js` registers its IPC handlers over this agent; the headless agent calls the same methods directly.

`client-desktop/device/*` stays the desktop end of the device protocol; `startDeviceChannel` now accepts injectable `now`/`sleep` for tests and agent control. `client-desktop/agent/agent.ts` wires the shared device agent to the device channel.

## Not built yet

- The loopback browser bridge (Phase 2): the agent serves no UI, opens no window, and has no `/api` RPC/sync relay of its own. A headless install is still paired by the Electron client's setup screen or by pre-populating `VRCX_Servers`.
- The no-tab state host (Phase 4): Discord presence, automatic settings backup, overlay state feed and alerts with no UI window open live in a renderer today and do not run in this process yet.
- Agent packaging, updater, autostart, tray, notifications and the server switcher UI (Phase 4).
- Multi-server hot switching inside one agent run: it starts on the stored default server and exits when the session is refused.

Tests: `server/test/client-desktop/agent.test.ts` runs the agent's session refresh, real reader/sender/outbox over a fake local HTTP server, custom-CA relaunch and native path helpers; `server/test/server-connection-device.test.ts` and `server/test/electron-sync-relay.test.ts` cover the Electron side over the same shared modules.
