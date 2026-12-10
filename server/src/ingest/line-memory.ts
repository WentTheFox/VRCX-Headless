/**
 * What upstream holds in memory that a line changes and a retry reads: the
 * video now playing and the last media URLs, which a retry would take for
 * the same video already stored, and the notifications the game-log source
 * pushed, which it would take for one already known. Put back when a write of
 * the line failed, before it is tried again.
 */
export function saveLineMemory(gameLogStore: Record<string, any>, notificationStore: Record<string, any>): () => void {
    const nowPlaying = { ...gameLogStore.nowPlaying };
    const { lastVideoUrl, lastResourceloadUrl } = gameLogStore;
    const notifications = [...(notificationStore.notificationTable?.data ?? [])];
    const unseen = [...(notificationStore.unseenNotifications ?? [])];
    return () => {
        gameLogStore.nowPlaying = nowPlaying;
        gameLogStore.setLastVideoUrl(lastVideoUrl);
        gameLogStore.setLastResourceloadUrl(lastResourceloadUrl);
        if (notificationStore.notificationTable) {
            notificationStore.notificationTable.data = notifications;
        }
        notificationStore.unseenNotifications = unseen;
    };
}
