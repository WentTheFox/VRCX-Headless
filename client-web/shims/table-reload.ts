/**
 * Reloads the Feed and Game Log tables from the database without writing
 * any setting. Upstream's loaders (`feedTableLookup` in `src/stores/feed.js`,
 * `gameLogTableLookup` in `src/stores/gameLog/index.js`) first save the table
 * filters to config; called on every client after a catch-up, that would echo
 * one client's unsaved filter to every other device and send each a settings
 * write it never made. So these copy the loaders' read half only: the same
 * store state, the same database method with the same arguments, and the
 * same handling of the rows it returns.
 *
 * Shared by the web and desktop clients. The copy must keep step with
 * upstream: `server/test/contract/router-reload.test.ts` parses both loaders
 * and these functions and fails when the database calls, their arguments,
 * the conditions choosing them or the statements after them differ. Keep
 * the local names and shapes upstream uses, so that comparison stays a plain
 * one.
 */
import { router } from '../../vrcx-patched/src/plugins/router.js';
import { database } from '../../vrcx-patched/src/services/database/index.js';
import { useDashboardStore } from '../../vrcx-patched/src/stores/dashboard.js';
import { useFeedStore } from '../../vrcx-patched/src/stores/feed.js';
import { useFriendStore } from '../../vrcx-patched/src/stores/friend.js';
import { useGameLogStore } from '../../vrcx-patched/src/stores/gameLog/index.js';
import { useVrcxStore } from '../../vrcx-patched/src/stores/vrcx.js';

/** `feedTableLookup`, from its `loading = true` on, without the three config writes before it. */
export async function reloadFeedTable(): Promise<void> {
    const feedStore = useFeedStore();
    const friendStore = useFriendStore();
    const vrcxStore = useVrcxStore();
    feedStore.feedTable.loading = true;
    try {
        let vipList = [];
        if (feedStore.feedTable.vip) {
            vipList = Array.from(friendStore.localFavoriteFriends.values());
        }
        const search = feedStore.feedTable.search.trim();
        const { dateFrom, dateTo, excludedUserIds } = feedStore.feedTable;
        const rows =
            search || dateFrom || dateTo
                ? await database.searchFeedDatabase(
                      search,
                      feedStore.feedTable.filter,
                      vipList,
                      vrcxStore.searchLimit,
                      dateFrom,
                      dateTo,
                      excludedUserIds
                  )
                : await database.lookupFeedDatabase(feedStore.feedTable.filter, vipList, undefined, excludedUserIds);
        feedStore.feedTableData = [];
        feedStore.feedTableData = [...feedStore.feedTableData, ...rows];
    } finally {
        feedStore.feedTable.loading = false;
    }
}

/**
 * As the Game Log store's route watcher does: loads the table, or the
 * sessions in sessions view, only while the Game Log page or a dashboard
 * panel showing it is open, and otherwise empties them. The watcher also
 * resets the sessions' raw rows and cursor, which the store does not expose;
 * the next sessions load resets them itself.
 */
export async function reloadGameLogTable(): Promise<void> {
    const gameLogStore = useGameLogStore();
    const dashboardStore = useDashboardStore();
    const value = router.currentRoute.value;
    const isDashboardPanel = value.name === 'dashboard' && dashboardStore.getDashboard(value.params.id, 'game-log');
    if (value.name === 'game-log' || isDashboardPanel) {
        if (gameLogStore.sessionsViewMode === 'sessions') {
            await gameLogStore.loadSessionsSegments();
        } else {
            await lookupGameLogTable();
        }
    } else {
        gameLogStore.gameLogTableData = [];
        gameLogStore.sessionsSegments = [];
        gameLogStore.sessionsHasMore = true;
    }
}

/** `gameLogTableLookup`, from its `loading = true` on, without the two config writes before it. */
export async function lookupGameLogTable(): Promise<void> {
    const gameLogStore = useGameLogStore();
    const friendStore = useFriendStore();
    const vrcxStore = useVrcxStore();
    gameLogStore.gameLogTable.loading = true;
    try {
        let vipList = [];
        if (gameLogStore.gameLogTable.vip) {
            vipList = Array.from(friendStore.localFavoriteFriends.values());
        }
        const search = gameLogStore.gameLogTable.search.trim();
        let rows = [];
        if (search) {
            rows = await database.searchGameLogDatabase(
                search,
                gameLogStore.gameLogTable.filter,
                vipList,
                vrcxStore.searchLimit
            );
        } else {
            rows = await database.lookupGameLogDatabase(gameLogStore.gameLogTable.filter, vipList);
        }

        for (const row of rows) {
            row.isFriend = gameLogStore.gameLogIsFriend(row);
            row.isFavorite = gameLogStore.gameLogIsFavorite(row);
        }
        gameLogStore.gameLogTableData = rows;
    } finally {
        gameLogStore.gameLogTable.loading = false;
    }
}
