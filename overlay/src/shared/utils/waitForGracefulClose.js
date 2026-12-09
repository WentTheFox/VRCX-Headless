/**
 * Fork-only. `AppApi.VrcClosedGracefully()`, but polled: resolves `true` as
 * soon as a read says VRChat quit cleanly, or `false` after `attempts` reads
 * that all said it didn't.
 *
 * VRChat writes its graceful-quit log line ("OnApplicationQuit"/
 * "HandleApplicationQuit") right as the process exits, while LogWatcher's
 * native thread rescans the log for it only once a second, on its own timer
 * (`Dotnet/LogWatcher.cs`'s ThreadLoop). A single read right after the exit
 * raced that rescan, so a clean, in-game exit read as a crash and VRChat was
 * relaunched (found live 2026-09-14; a fixed 2 s delay still lost the race on
 * 2026-09-16). Polling for up to 10 s doesn't depend on how long the flush
 * and rescan take.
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
