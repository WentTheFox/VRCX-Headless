/**
 * The row router's actions (`shared/link/row-router.ts`), each a call into
 * upstream's stores, for both clients. The stores are imported when the
 * first action runs: the database shim that creates the router is itself
 * what those stores import, and they need the app's Pinia. Once loaded,
 * actions run synchronously, so a row lands in the order the router chose,
 * not after a lookup that replied meanwhile.
 */
import type { RowGroup, RowRouterActions } from '../../shared/link/row-router.ts';

type Stores = {
    feed: () => { addFeedEntry: (row: unknown) => void; feedTable: { filter: unknown } };
    gameLog: () => { addGameLog: (row: unknown) => void; gameLogTable: { filter: unknown } };
    notification: () => { queueFeedNoty: (row: unknown) => void };
    sharedFeed: () => { addEntry: (row: unknown) => unknown };
    friend: () => { initFriendLogHistoryTable: () => unknown };
    reloadFeedTable: () => Promise<void>;
    reloadGameLogTable: () => Promise<void>;
};

let stores: Stores | null = null;
let loading: Promise<Stores> | null = null;

function load(): Promise<Stores> {
    loading ??= Promise.all([
        import('../../vrcx-patched/src/stores/feed.js'),
        import('../../vrcx-patched/src/stores/gameLog/index.js'),
        import('../../vrcx-patched/src/stores/notification/index.js'),
        import('../../vrcx-patched/src/stores/sharedFeed.js'),
        import('../../vrcx-patched/src/stores/friend.js'),
        import('./table-reload.ts')
    ]).then(([feed, gameLog, notification, sharedFeed, friend, reload]) => {
        stores = {
            feed: feed.useFeedStore,
            gameLog: gameLog.useGameLogStore,
            notification: notification.useNotificationStore,
            sharedFeed: sharedFeed.useSharedFeedStore,
            friend: friend.useFriendStore,
            reloadFeedTable: reload.reloadFeedTable,
            reloadGameLogTable: reload.reloadGameLogTable
        };
        return stores;
    });
    loading.catch(() => {
        loading = null;
    });
    return loading;
}

/** Runs `fn` with the stores: at once when they are loaded, else once they are. */
function withStores<T>(fn: (loaded: Stores) => T): T | Promise<T> {
    return stores ? fn(stores) : load().then(fn);
}

function holdsFilter(loaded: Stores, group: RowGroup, filter: unknown): boolean {
    return group === 'feed'
        ? loaded.feed().feedTable.filter === filter
        : loaded.gameLog().gameLogTable.filter === filter;
}

/**
 * Whether `filter` is the filter array a table's store holds: the loaders
 * (`feedTableLookup`, `gameLogTableLookup`, `table-reload.ts`) pass that very
 * array. Until the stores are loaded the answer waits for them: a dashboard's
 * or the wrist feed's lookup taken for the table's would mark rows shown that
 * the table never got, and their pushes would be dropped.
 */
export function isTableFilter(group: RowGroup, filter: unknown): boolean | Promise<boolean> {
    if (stores) {
        return holdsFilter(stores, group, filter);
    }
    return load().then(
        (loaded) => holdsFilter(loaded, group, filter),
        // Without the stores there is no table to fill: a lookup that cannot be told apart is not the table's.
        () => false
    );
}

export function buildRowRouterActions(): RowRouterActions {
    return {
        addFeedEntry: (row) => withStores((s) => s.feed().addFeedEntry(row)),
        addGameLog: (row) => withStores((s) => s.gameLog().addGameLog(row)),
        queueFeedNoty: (row) => withStores((s) => s.notification().queueFeedNoty(row)),
        addSharedFeedEntry: (row) => withStores((s) => s.sharedFeed().addEntry(row)),
        initFriendLogHistoryTable: () => withStores((s) => s.friend().initFriendLogHistoryTable()),
        reloadTable: (group) => withStores((s) => (group === 'feed' ? s.reloadFeedTable() : s.reloadGameLogTable()))
    };
}
