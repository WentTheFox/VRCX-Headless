/**
 * Decides whether this desktop takes the hourly automatic VRChat settings
 * backup. The backup is stored in the shared settings, and its last-backup
 * date is shared too, so a device that cannot take a real backup must not
 * try: it would at best store nothing and at worst hold the slot. Only a
 * device with VRChat's registry folder that holds the game seat or ran the
 * game in the last 24 hours qualifies; a PC without VRChat therefore never
 * takes one.
 *
 * When the game last ran is machine-local (`VRCXStorage`), written by the
 * desktop's update loop while `AppApi.IsGameRunning()` is true.
 */

export const LAST_GAME_RUNNING_KEY = 'VRCX_lastGameRunningAt';
export const RECENT_PLAY_MS = 24 * 60 * 60 * 1000;
// The store rewrites its file on every change, so the second-by-second poll
// records at most once a minute.
const RECORD_INTERVAL_MS = 60 * 1000;

/** Records, for the update loop that owns it, that the game is running on this machine. */
export function createGameRunningRecorder() {
    let lastRecordedAt = 0;
    return {
        /**
         * @param isGameRunning What `AppApi.IsGameRunning()` answered
         * @param now Epoch ms
         */
        async note(isGameRunning: boolean, now: number = Date.now()): Promise<void> {
            if (!isGameRunning || now - lastRecordedAt < RECORD_INTERVAL_MS) {
                return;
            }
            lastRecordedAt = now;
            await VRCXStorage.Set(LAST_GAME_RUNNING_KEY, String(now));
        }
    };
}

/**
 * Takes the automatic backup if this device qualifies; the store itself
 * still checks whether one is due.
 *
 * @param vrcxStore The store holding `tryAutoBackupVrcRegistry`
 * @param now Epoch ms
 * @param holdsSeat Whether the server's last `hello` reply gave this device the game seat
 * @returns Whether the device qualified
 */
export async function maybeAutoBackup(
    vrcxStore: { tryAutoBackupVrcRegistry: () => Promise<void> },
    now: number = Date.now(),
    holdsSeat = false
): Promise<boolean> {
    if (!(await AppApi.HasVRChatRegistryFolder())) {
        return false;
    }
    if (!holdsSeat) {
        const lastRunningAt = Number(await VRCXStorage.Get(LAST_GAME_RUNNING_KEY));
        if (!Number.isFinite(lastRunningAt) || lastRunningAt <= 0 || now - lastRunningAt > RECENT_PLAY_MS) {
            return false;
        }
    }
    await vrcxStore.tryAutoBackupVrcRegistry();
    return true;
}
