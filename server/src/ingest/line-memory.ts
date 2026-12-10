/**
 * What upstream holds in memory that a line changes and a retry reads, put
 * back when a write of the line failed, before it is tried again:
 *
 * - The video now playing, the last media URLs, and the "Now Playing" spec's private memory (the row it last stored,
 *   whose title it marks filled in before the write, and the players it follows), which a retry would take for the same
 *   video already stored. Only device lines change them, one at a time, so they are put back whole.
 * - The notifications the game-log source recovered. The pipeline delivers notifications, and clients mark them seen,
 *   while a line awaits its writes, so the whole lists are not put back: that would drop a notification delivered
 *   meanwhile, or bring back one marked seen. Only the notifications the attempt itself added are taken back, as the
 *   handler names them.
 */
type Notification = { id: string };

export type LineMemory = {
    /** Upstream's game-log notification handler, noting the notification an attempt adds. */
    handleGameLogNotification(gameLog: { dt: string; json: string }): Promise<void>;
    /** Saves the memory before an attempt. @returns A function that puts back what the attempt changed */
    save(): () => void;
};

export function createLineMemory(
    gameLogStore: Record<string, any>,
    notificationStore: Record<string, any>
): LineMemory {
    // Lines run one at a time (the replay turn), so one attempt is noted at a time.
    let added: Notification[] | null = null;
    return {
        async handleGameLogNotification(gameLog) {
            const ref = (await notificationStore.handleGameLogNotification(gameLog)) as Notification | undefined;
            if (ref) {
                added?.push(ref);
            }
        },
        save() {
            const nowPlaying = { ...gameLogStore.nowPlaying };
            const { lastVideoUrl, lastResourceloadUrl } = gameLogStore;
            const restoreNowPlaying: () => void = gameLogStore.saveNowPlayingMemory();
            const attempt: Notification[] = [];
            added = attempt;
            return () => {
                if (added === attempt) {
                    added = null;
                }
                gameLogStore.nowPlaying = nowPlaying;
                restoreNowPlaying();
                gameLogStore.setLastVideoUrl(lastVideoUrl);
                gameLogStore.setLastResourceloadUrl(lastResourceloadUrl);
                takeBack(notificationStore, attempt);
            };
        }
    };
}

/**
 * Removes the notifications an attempt added, by identity: one the pipeline
 * delivered again meanwhile replaced the attempt's object, and stays.
 */
function takeBack(notificationStore: Record<string, any>, attempt: Notification[]): void {
    const table: Notification[] | undefined = notificationStore.notificationTable?.data;
    for (const ref of attempt) {
        const at = table?.indexOf(ref) ?? -1;
        if (at === -1) {
            continue;
        }
        table.splice(at, 1);
        if (!table.some((row) => row.id === ref.id)) {
            const unseen: string[] = notificationStore.unseenNotifications ?? [];
            const seenAt = unseen.indexOf(ref.id);
            if (seenAt !== -1) {
                unseen.splice(seenAt, 1);
            }
        }
    }
}
