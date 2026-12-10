---
status: accepted
date: 2026-12-10
decision-makers: owner
---

# Keep the desktop outbox in append-only files under VRCX's data folder, on both systems

## Context and Problem Statement

The desktop reader stores the events it has not yet sent to the server in an outbox on disk ([device channel](../architecture/device-channel.md#outbox-files), "Outbox files"). Most of them can be read again from the VRChat log, but the non-replayable ones cannot: a game start or stop with its exact time, and the crash-relaunch row. The spec first stored the outbox in IndexedDB in the desktop renderer, written with strict durability, and named a fallback, an append-only file written through the main process (the spike list in [testing](../architecture/testing.md)).

Where does the outbox live so that it survives restarts and updates of the client, and a cleaner emptying a cache folder?

## Considered Options

- IndexedDB in the main window's renderer, on both OSes
- An append-only file written through the main process, on both OSes
- IndexedDB on Windows, and the file under the config folder (`~/.config/VRCX/`, `getVRCXPath()`) on Linux

## Decision Outcome

Chosen option: "An append-only file written through the main process, on both OSes". The owner took the decision in person on 10 December 2026. The files live under VRCX's own data folder (`getVRCXPath()`: `%APPDATA%\VRCX` on Windows, `~/.config/VRCX` on Linux), in `device-outbox/`, one folder per server.

- **Format:** numbered segment files, append-only, one event per line, each line with a checksum (CRC-32 of its JSON).
- **Durability:** non-replayable events (`state` events, forwarded crash-relaunch lines) are fsynced before the append resolves; replayable log lines are fsynced in batches, about every 500 ms.
- **Trim:** once every event in a segment is acknowledged, the whole file is deleted. Files are never rewritten.
- **Recovery:** on open, a torn or bad-checksum last line is dropped. Each run appends to a new segment, so a torn line stays the last line of its file.
- **Caps:** 100,000 events or 50 MiB. On overflow, only replayable events are dropped.
- **Access:** through the main process (`src-electron/deviceOutbox.js`, with the `vrcx-outbox-read`, `-append` and `-trim` handlers in `src-electron/serverConnection.js`); the renderer's `client-desktop/device/outbox.ts` keeps the API the phase 4 plan names.

One code path on both systems, in a folder no cleaner treats as disposable, under the fork's control rather than Chromium's storage rules. The hand checks of IndexedDB this record used to list are no longer needed, and neither is its open question of a Linux outbox under `~/.cache`: the files are not in the Electron profile.

### Consequences

- Good, because the outbox is outside `~/.cache` (risk 1 below), outside the profile upstream's Electron build shares (risk 2), and not subject to Chromium's eviction (risk 3) or to a backing-store migration between Electron versions (risk 4).
- Good, because a test can write, tear and reopen the files in CI, where IndexedDB's durability across an update could only be checked by hand.
- Bad, because the outbox needs main-process code, three IPC handlers and preload entries (one patch amended), where IndexedDB needed none.
- Bad, because the main process repeats `main.js`'s `getVRCXPath()`, which `main.js` keeps to itself; a test checks the two agree.

## More Information

### Why not IndexedDB

Read from upstream at the pinned commit plus the fork's patches (`vrcx/src-electron/main.js`, `forkUpdater.js`, `windowsUpdateScript.js`, `electron-builder.config.js`), Electron 45. The code reading found nothing in Electron's handling of restarts and updates that would lose IndexedDB: the profile path is fixed and outside the app, the main window uses the default persistent session, and the `file://` origin is the same for every install location. The risks were around it rather than in it:

1. **Linux keeps the profile in a cache folder.** `main.js` sets `userData` to `$XDG_CACHE_HOME/VRCX/ElectronUserData` (`~/.cache/…`) on Linux and `~/Library/Caches/VRCX/ElectronUserData` on macOS. By the XDG spec that is data that may be deleted: cleaners such as BleachBit empty it, and some setups mount it on tmpfs. Windows uses the roaming `%APPDATA%\VRCX\ElectronUserData`, which is not cleaned.
2. **The profile is shared with upstream VRCX's Electron build**, which uses the same `getElectronUserDataPath()`. An older upstream Electron opening a profile a newer one wrote is not supported by Chromium.
3. **Eviction under disk pressure** of best-effort storage, unless `navigator.storage.persist()` was granted.
4. **Rollback across Chromium versions.** A newer Electron may migrate the IndexedDB backing store so that an older build cannot open it.

Moving the whole Electron profile out of `~/.cache` was not an option: upstream chose the path, and moving it would lose every existing user's session data.

### What an update replaces

- Windows: `windowsUpdateScript.js` waits for the old process, kills it with `taskkill /F` if it has not exited, runs the NSIS installer and starts the new exe. The installer replaces the install folder, not `%APPDATA%\VRCX`. An update can hard-kill the app, so a non-replayable event is fsynced before it counts as stored.
- Linux: the AppImage is renamed aside and the new one moved into place; `~/.config/VRCX` is not touched.

`app.requestSingleInstanceLock()` is held per profile, so two copies of the client never write the same outbox folder at once.
