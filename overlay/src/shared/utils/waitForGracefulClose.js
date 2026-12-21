/**
 * Fork-only. `AppApi.VrcClosedGracefully()`, but polled: resolves `true` as
 * soon as a read says VRChat quit cleanly, or `false` after `attempts` reads
 * that all said it didn't.
 *
 * VRChat writes its graceful-quit log line ("OnApplicationQuit"/
 * "HandleApplicationQuit") right as the process exits, while LogWatcher's
 * native thread rescans the log for it only once a second, on its own timer
 * (`Dotnet/LogWatcher.cs`'s ThreadLoop). A single read right after the exit
 * can race that rescan, and a clean, in-game exit would then read as a crash.
 * Polling for up to 10 s doesn't depend on how long the flush and rescan take.
 * (The relaunches after clean quits seen on 2026-09-14 and 09-16 were mostly
 * another cause: on the Electron client the flag was read from a watcher that
 * never ran, fixed in `patches/windows-native-dotnet/graceful-quit-seen-by-appapi.patch`.)
 *
 * `src/coordinators/gameCoordinator.js`'s `runCheckIfGameCrashedFlow` calls
 * this in place of `AppApi.VrcClosedGracefully()`, so upstream's function is
 * otherwise unchanged (AGENTS.md §2, invariant 7).
 *
 * @param {{ attempts?: number; intervalMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export function waitForGracefulClose({ attempts = 10, intervalMs = 1000 } = {}) {
    return new Promise((resolve, reject) => {
        const read = (attempt) => {
            AppApi.VrcClosedGracefully().then((result) => {
                if (result) {
                    resolve(true);
                } else if (attempt >= attempts - 1) {
                    resolve(false);
                } else {
                    setTimeout(() => read(attempt + 1), intervalMs);
                }
            }, reject);
        };
        read(0);
    });
}
