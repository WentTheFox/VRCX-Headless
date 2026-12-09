---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# Keep the desktop outbox in IndexedDB, unless the hand checks or the Linux cache folder rule it out

## Context and Problem Statement

The desktop reader stores the events it has not yet sent to the server in an outbox on disk ([06 §3](../specs/single-owner-sync/06-device-channel.md), "Outbox"). Most of them can be read again from the VRChat log, but the non-replayable ones cannot: a game start or stop with its exact time, and the crash-relaunch row. The spec stores the outbox in IndexedDB in the desktop renderer, written with strict durability, and names a fallback, an append-only file written through the main process (the spike list in [09 §6](../specs/single-owner-sync/09-tests.md)).

Does IndexedDB in the desktop renderer keep its data across restarts and updates of the client? It passes if events written before a restart and before an update are read back.

## Considered Options

- IndexedDB in the main window's renderer, on both OSes
- An append-only file written through the main process, on both OSes
- IndexedDB on Windows, and the file under the config folder (`~/.config/VRCX/`, `getVRCXPath()`) on Linux

## Decision Outcome

Not taken yet. Provisionally: IndexedDB, because the code reading under "More Information" finds nothing in Electron's handling of restarts and updates that would lose it. The profile path is fixed and outside the app, the main window uses the default persistent session, and the origin is the same for every install location. The hand checks below decide it; they need release builds on Windows (NSIS installer) and Linux (AppImage) and could not be run where this record was written.

If the hand checks pass, IndexedDB is acceptable, with two conditions for the reader: it asks for `{ durability: 'strict' }` on every write rather than relying on Chromium's default, and it calls `navigator.storage.persist()` once at start and logs the answer. Whether risk 1 is acceptable is the open question below.

Open question for the owner: if every step passes on both OSes, is a Linux outbox under `~/.cache` acceptable? Losing it loses only the non-replayable events not yet sent, since the log is replayed from the server's cursor, but those are exactly the events the outbox exists to keep. The alternative keeps IndexedDB on Windows and puts the outbox in the fallback file under the config folder on Linux (`~/.config/VRCX/`, `getVRCXPath()`), which no cleaner treats as disposable; or uses the file on both OSes so there is one code path. Moving the whole Electron profile out of `~/.cache` is not an option: upstream chose the path, and moving it would lose every existing user's session data.

When the decision is taken, record which option and, for the file, its location; if it is the file, [06 §3](../specs/single-owner-sync/06-device-channel.md)'s outbox paragraph changes in the same pull request to name it.

### Consequences

- Good, because IndexedDB needs no main-process code or IPC, and with strict durability a committed write survives a process kill and should survive a power loss (hand step 7).
- Bad, because of the risks around it rather than in it:

1. **Linux keeps the profile in a cache folder.** `~/.cache` is, by the XDG spec, data that may be deleted: cleaners such as BleachBit empty it, and some setups mount it on tmpfs. The outbox would go with it. macOS's `~/Library/Caches` is the same, and the system may purge it when the disk is low. Windows uses the roaming `%APPDATA%`, which is not cleaned.
2. **The profile is shared with upstream VRCX's Electron build.** Upstream uses the same `getElectronUserDataPath()`, so on Linux an upstream VRCX AppImage and this client open the same profile and the same `file://` origin. They cannot run at once (the single-instance lock is per profile), and if upstream ships an older Electron, its Chromium opens a profile a newer one wrote, which Chromium does not support. Upstream does not use IndexedDB today, so nothing it does would delete the outbox, but a downgrade can leave storage unreadable.
3. **Eviction under disk pressure.** Chromium may evict "best-effort" storage when the disk runs low, unless `navigator.storage.persist()` was granted. Electron grants permission requests by default when no handler is set, and `main.js` sets none, so `persist()` is expected to return `true`; the hand check records it.
4. **Rollback across Chromium versions.** A release that moves to a newer Electron may migrate the IndexedDB backing store, and an older build may not open the result. The fork updater does not install older releases, but a person can.

## More Information

### What the code says

Read from upstream at the pinned commit plus the fork's patches (`vrcx/src-electron/main.js`, `forkUpdater.js`, `windowsUpdateScript.js`, `electron-builder.config.js`), Electron 45.

**The profile path is fixed and outside the app.** `main.js` sets `userData` itself, at module load, before `app.whenReady()` (`getElectronUserDataPath()`, `app.setPath('userData', …)`):

| OS      | `userData`                                             | IndexedDB files                                    |
| ------- | ------------------------------------------------------ | -------------------------------------------------- |
| Windows | `%APPDATA%\VRCX\ElectronUserData` (roaming profile)    | `…\ElectronUserData\IndexedDB\file__0.indexeddb.*` |
| Linux   | `$XDG_CACHE_HOME/VRCX/ElectronUserData` (`~/.cache/…`) | `…/ElectronUserData/IndexedDB/file__0.indexeddb.*` |
| macOS   | `~/Library/Caches/VRCX/ElectronUserData`               | as Linux                                           |

None of these is inside the install folder or the AppImage, so replacing the app does not touch them.

**The main window uses the default, persistent session.** `createWindow()` sets no `partition` for the main window, so the renderer's storage lives on disk under `userData`. The VR overlay window uses `partition: 'vrcx-vr-overlay'`, which has no `persist:` prefix and is therefore in memory only: the outbox must live in the main window, never the overlay.

**The origin does not depend on where the app is installed.** The app is loaded with `loadFile(<app>/build/html/index.html)`, so its origin is `file://`. Chromium keys storage for every `file://` page by that one origin (`file__0` on disk), not by the path. The AppImage's mount point, which changes on every start (`/tmp/.mount_XXXX`), and the NSIS install folder therefore do not change which database the page opens.

**Nothing in the fork clears storage.** There is no `clearStorageData`, `clearCache` or `clearData` call in `src-electron/`, `overlay/` or `client-desktop/`. Upstream's `migrateLocalStorage()` (`src/plugins/interopApi.js`) only moves a few `localStorage` keys into the config table; it does not touch IndexedDB.

**What an update replaces.**

- Windows: `windowsUpdateScript.js` waits for the old process, kills it with `taskkill /F` if it has not exited, runs the downloaded NSIS installer, and starts the new exe. electron-builder's one-click NSIS installer replaces the install folder; it does not delete app data by default (`deleteAppDataOnUninstall` is unset), and the folder it would delete is its own, named after the app, not `%APPDATA%\VRCX`. An update can therefore hard-kill the app: committed transactions must survive a process kill, which IndexedDB's backing store does once a transaction's `complete` has fired.
- Linux: `Update.DownloadUpdate` renames the old AppImage aside and moves the new one into place, then `forkUpdater.js` relaunches it. `~/.cache/VRCX/ElectronUserData` is not touched.

**One instance per profile.** `app.requestSingleInstanceLock()` is held per `userData`, so two copies of the client never open the database at once.

### Still to verify by hand

Release builds only (not `pnpm run dev-linux`), on Windows with the NSIS installer and on Linux with the AppImage. Open DevTools from the tray menu ("DevTools"), paste the snippet below into the console of the main window, then:

| #   | Step                                                                                                                                                                              | Windows | Linux |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| 1   | `await outboxCheck.write(1000)`: record `persisted`, `origin` and the Electron version it prints                                                                                  |         |       |
| 2   | Quit from the tray, start again, paste the snippet, `await outboxCheck.read()`: expect 1,000 events, no gaps                                                                      |         |       |
| 3   | `await outboxCheck.writeOne()`, then kill the process the moment it prints (Task Manager "End task" on the main process, `kill -9`); start, `read()`: the printed number is there |         |       |
| 4   | Update from build N to N+1 through the fork updater; `read()` after the restart                                                                                                   |         |       |
| 5   | Linux: move the AppImage to another folder and start it from there; `read()`                                                                                                      | n/a     |       |
| 6   | Windows: run the same version's installer over the top; `read()`                                                                                                                  |         | n/a   |
| 7   | Optional, in a VM: `writeOne()`, then power the VM off the moment it prints; start, `read()`                                                                                      |         |       |

Afterwards `await outboxCheck.remove()` deletes the test database. Record the OS versions, the two build versions of step 4, each step's counts and the `persisted` result in this record, then set the status.

```js
// Outbox durability check: paste into the DevTools console of the main window.
// await outboxCheck.write(1000) | await outboxCheck.writeOne() | await outboxCheck.read() | await outboxCheck.remove()
globalThis.outboxCheck = (() => {
  const NAME = 'outbox-durability-check';
  const STORE = 'events';
  const request = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const open = () => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'n' });
    return request(req);
  };
  const commit = (tx) =>
    new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

  async function read() {
    const db = await open();
    const events = await request(db.transaction(STORE).objectStore(STORE).getAll());
    db.close();
    const numbers = events.map((event) => event.n);
    const max = numbers.length ? numbers[numbers.length - 1] : 0;
    const gaps = numbers.filter((n, i) => i > 0 && n !== numbers[i - 1] + 1).length;
    const result = { count: numbers.length, min: numbers[0] ?? 0, max, gaps, last: events.at(-1)?.at };
    console.log('outbox check read', result);
    return result;
  }

  async function write(count = 1000, perTransaction = 50) {
    const start = (await read()).max + 1;
    const db = await open();
    for (let first = start; first < start + count; first += perTransaction) {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      const last = Math.min(first + perTransaction, start + count);
      for (let n = first; n < last; n++) {
        tx.objectStore(STORE).put({ n, at: new Date().toISOString() });
      }
      await commit(tx);
    }
    db.close();
    const result = {
      wrote: count,
      from: start,
      to: start + count - 1,
      persisted: await navigator.storage.persist(),
      estimate: await navigator.storage.estimate(),
      origin: location.origin,
      userAgent: navigator.userAgent
    };
    console.log('outbox check write', result);
    return result;
  }

  async function writeOne() {
    const { to } = await write(1, 1);
    console.log(`committed event ${to}: kill the app now`);
    return to;
  }

  const remove = () => request(indexedDB.deleteDatabase(NAME));

  return { read, write, writeOne, remove };
})();
```
