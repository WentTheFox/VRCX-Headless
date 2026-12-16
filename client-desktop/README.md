# Building the desktop client

The Electron desktop client (`client-desktop/**` + `vrcx/src-electron/**`, with the fork's patches) never opens `VRCX.sqlite3` or talks to VRChat's API itself: it always connects to a `serve` instance running elsewhere ([`server/README.md`](../server/README.md)). Releases are built by CI ([`docs/release.md`](../docs/release.md)); this is the manual sequence.

## Prerequisites

- .NET 10 SDK
- Node ≥ 24.15, with `pnpm run vrcx:apply` and then `pnpm install --frozen-lockfile` run at the repo root (README's "Building from source")

## 1. Build the .NET side

Compiles the native bindings (`AppApiElectron`, `Discord`, `LogWatcher`, `AssetBundleManager`, `AppApiVrElectron`) into `vrcx/build/Electron/<rid>/`. One project covers every OS and arch; the RID picks the target (`linux-x64`, `linux-arm64`, `win-x64`, `win-arm64`).

```bash
dotnet build 'vrcx/Dotnet/VRCX-Electron.csproj' -p:Configuration=Release -p:WarningLevel=0 -p:Platform=x64 -t:"Restore;Clean;Build" -m -r linux-x64
```

## 2. Build the Vue app and package

```bash
pnpm run prod-linux            # vrcx/build/html; "linux" means the Electron build, on every OS
pnpm run build-electron        # x64; or build-electron-arm64
```

`build-electron` first downloads a self-contained .NET runtime (needs network), then runs electron-builder. Output in `vrcx/build/`: an AppImage on Linux, an NSIS installer plus `win-unpacked/` on Windows. For a quick unpackaged run: `pnpm run start-electron` after `prod-linux`.

The `PLATFORM=linux`/`LINUX` naming is upstream's and means "Electron", not the host OS; see `AGENTS.md` §1 for what each OS supports.

## Lightweight agent (Phases 1–5)

`pnpm run agent` starts the windowless Node agent: it loads the `.NET` backend from
`vrcx/build/Electron/<rid>/VRCX-Headless.cjs` (or the bundled `dotnet-runtime`), refreshes the
stored default server's bearer session, runs the game-log device channel, serves the desktop
renderer and setup page through a loopback HTTP/WebSocket bridge (`127.0.0.1`, per-run token
exchanged for an HttpOnly cookie, origin/Host checks, server token kept in the agent), and starts
the no-tab state host child process that runs upstream's store graph for the VR overlay feed,
Discord presence, automatic settings backup and native notifications. The page gets the same
`window.interopApi`, `window.electron` and `window.vrcxDesktopAgent` surfaces as Electron's preload;
without a paired server it serves the setup page. Populate `VRCX.json` (`VRCX_Servers`) or pair
through the setup page first.

- `pnpm run lightweight:package` stages `dist/lightweight/VRCX-Headless-Agent_<version>_<rid>/`
  with the source, built renderer, `.NET` backend/runtime, production Node modules and install
  files from `client-desktop/packaging/` (`install-linux.sh` for a systemd user unit, desktop/URI
  handler and autostart; `install-windows.ps1` for Start Menu/Startup shortcuts, `vrcx://` protocol
  and the Run key).
- The lightweight build is headless-server-only (no local mode); local mode stays in Electron.
- `pnpm run agent -- --no-open --port=0` runs without opening a browser; a second launch reuses the
  running agent through `<VRCX data>/agent-control.json` and forwards `vrcx://` deep links.

See [`docs/architecture/desktop-agent.md`](../docs/architecture/desktop-agent.md) for the bridge,
state host, security model, packaging and tests.

## Local and headless mode

The desktop client has two modes, kept in `VRCX.json` as `VRCX_DesktopMode`:

- **`local`** (the default for a new install): upstream's desktop app. `VRCX.sqlite3` and the VRChat login live on this machine. The status bar shows **Local**, which opens the way to the other mode.
- **`headless`**: a headless server owns both and this client relays to it (everything below). An install that already had a server stays in this mode.

The status bar's **Local** entry offers **Move my data to a server** (sends a snapshot of this database to the server, which replaces its own data after a backup, then the app reopens as its client) and **Use a server that already has my data** (connect only; nothing is sent). Both ask for the server URL and a current 6-digit code, and the server must already have TOTP set up. The local database is never changed or deleted. There is no way back in the UI yet. See [`server/README.md`](../server/README.md#importing-a-desktop-database) for what the server does with it.

## First run (headless mode)

There is no bundled server. Without a valid stored session the client opens its setup page (`overlay/client-desktop/setup.html`):

1. Enter the URL of a running `serve` instance.
2. Enter the current 6-digit TOTP code, or, if the server has never been enrolled, scan the QR code shown and confirm a code (the server side: `server/README.md`'s "TOTP setup").

Sessions survive `serve` restarts and are refreshed at every launch, so this screen returns only if you were never paired, logged out, or didn't open the app for 180 days.

When several servers are known, the screen lists them all: clicking one reuses its stored session, and **Set default** chooses which one the next launch connects to. A self-signed server certificate can be imported from this screen.

## Device outbox (headless mode)

The desktop sends its game-log lines and game state to the server over the device channel (`/api/device/*`, its bearer session only; `client-desktop/device/`). Events wait in an outbox on disk until the server acknowledges them, so a game start or stop, with its exact time, survives the server being down and the app or the machine restarting.

- **Where:** under VRCX's own data folder, one folder per server: `%APPDATA%\VRCX\device-outbox\<server>\` on Windows, `~/.config/VRCX/device-outbox/<server>/` on Linux. Not the Electron profile, which Linux keeps in `~/.cache`. Switching servers leaves the other server's outbox on disk; it is sent when the desktop next uses that server.
- **Format:** numbered segment files (`00000001.seg`, …), append-only, one record per line, each line with a CRC-32 of its JSON. A line torn by a crash is skipped on the next start. A segment is deleted whole once everything in it is acknowledged; files are never rewritten.
- **Durability:** game-state events and forwarded crash-relaunch lines are fsynced before they count as stored; log lines, which can be read again from VRChat's log, are fsynced in batches about every 500 ms.
- **Caps:** 100,000 events or 50 MiB. When full, the log lines are dropped (the log is replayed from the server's cursor instead); game-state events and crash-relaunch lines never are.
- **Replay:** after the server answers `restart`, or the outbox overflows, the desktop starts a new stream and replays the log from the server's cursor. Until that replay starts, live log lines are not stored, and a replay that fails or is cut short has the lines it stored discarded before the next one. No line is lost only because the device reader replays across log files from the server's cursor, and the server's cursor (a time and a hash of the line) skips lines it has already seen.
- The stream id and the device id are kept in `VRCX.json` (`VRCX_DeviceStreams`, `VRCX_DeviceId`). Deleting a server's outbox folder loses its unsent game-state events and forwarded lines (such as the crash-relaunch row), which no log line can bring back; unsent log lines are replayed, from the VRChat log files that still exist.

## Device reader (headless mode)

In headless mode `window.LogWatcher` is the device reader (`client-desktop/device/reader.ts`), which wraps the native LogWatcher: upstream gets the same lines as before, and each line is also copied to the outbox. Screenshots, stickers and the other desktop-only line types stay out of it, except VRChat quitting. The server stores the game-log rows of these lines; the desktop's own game-log writes are answered empty, and the rows arrive from the server. The one row only the desktop can compute, that it relaunched VRChat after a crash, is added to the outbox as a line of its own (`client-desktop/device/forward-line.ts`).

- It runs from start-up, signed in or not, and whether or not the server can be reached: game-state changes and log lines are stored from the first second. Upstream is handed log lines only while signed in, as before.
- It reads the log from one second before the server's cursor. If the server cannot be reached at start, it reads from the newest line it stored instead (`VRCX_DeviceReaderCursors` in `VRCX.json`), and when the server answers it reads again only the lines the server lacks and puts them ahead of what it stored. That pending read is kept with the cursor, so it still happens if the app is closed or stops before the server answers.
- After an overflow or a `restart` it reads every log file written since the server's cursor, so the replay crosses from one VRChat session's file to the next.
- It needs a preload with the device channel; with an older one the native LogWatcher is left in place.

## Troubleshooting (Linux)

**Opens to the setup screen although it was paired.** The _default_ server (★) is probably the unreachable one, e.g. an old test server. Pick another entry, and use **Set default**.

**Crashes at launch, or the taskbar icon appears and vanishes.** Run the AppImage from a terminal:

- **GPU/Vulkan driver crash** (`'--ozone-platform=wayland' is not compatible with Vulkan` … `GPU process isn't usable. Goodbye.`, or a SIGSEGV of the GPU process under X11): launch with `--disable-gpu`, on the command line or in the `.desktop` file's `Exec=` line. It isn't the default because it costs working GPUs their acceleration.
- **Stale FUSE mount** after a `kill -9`: every launch fails silently. `mount | grep AppImage` shows it; clear it with `fusermount -u <mount path>` (or `umount -l`). A normal `kill` doesn't cause this.

**No window and no logs at all, with a custom CA certificate imported.** The self-relaunch that sets `NODE_EXTRA_CA_CERTS` is unreliable in packaged AppImages, so the app writes the variable into the `.desktop` file's `Exec=` line at every start. If you launch some other way, set it yourself:

```
Exec=env NODE_EXTRA_CA_CERTS=<path-to-custom-ca.pem> <path-to-AppImage> --ozone-platform-hint=auto
```

The certificate is at `~/.config/VRCX/custom-ca.pem`; the `.desktop` file is normally `~/.local/share/applications/VRCX-Headless.desktop`.

## CI

- `.github/workflows/client-desktop.yaml` (pushes and PRs touching client code): builds the .NET side, the Vue app and the x64 AppImage, boots it under `xvfb-run` to check it starts, packages and smoke-tests the lightweight agent, uploads artifacts, and builds both client bundles on Windows too. No signing, no publishing.
- `.github/workflows/desktop-release.yaml`: the release build, on a release tag ([`docs/release.md`](../docs/release.md)).
