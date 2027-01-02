/**
 * What a resync does about each of upstream's login-time watchers: every `watch`
 * whose source reads `watchState.isLoggedIn`, `isFriendsLoaded` or
 * `isFavoritesLoaded`.
 *
 * A resync never changes `isLoggedIn`, so the loaders keyed on it do not
 * run by themselves; the full form toggles `isFriendsLoaded`, so those keyed
 * on it run in that form, and the desktop form, which leaves it set, calls
 * the ones it needs. Each watcher is therefore one of:
 *
 * - `call`: the resync runs its loader (`run`), in the forms named;
 * - `covered`: another step of the resync loads the same thing;
 * - `skip`: nothing it loads changes during a gap, or it only resets state at sign-out.
 *
 * `server/test/contract/login-loaders.test.ts` finds every such watcher in
 * upstream and fails on one missing here, or an entry whose watcher has gone.
 * An entry names its watcher by file, the flags its source reads and the
 * functions its callback calls, which survive line moves.
 */
import type { ResyncForm } from '../../shared/link/actions.ts';

export type LoginLoader = {
    file: string;
    flags: string[];
    /** The functions the watcher's callback calls, sorted. */
    calls: string[];
    decision: 'call' | 'covered' | 'skip';
    reason: string;
    /** For `call`: the forms that run it (the full form already runs those keyed on "friends loaded"). */
    forms?: ResyncForm[];
    run?: () => Promise<unknown>;
};

const BOTH: ResyncForm[] = ['full', 'desktop'];
const DESKTOP: ResyncForm[] = ['desktop'];

export const LOGIN_LOADERS: LoginLoader[] = [
    {
        file: 'coordinators/searchIndexCoordinator.js',
        flags: ['isLoggedIn'],
        calls: ['clearAvatars', 'clearFavorites', 'clearFriends', 'clearGroups', 'clearWorlds'],
        decision: 'skip',
        reason: 'clears the search indexes at sign-out; the reloads keep them current'
    },
    {
        file: 'stores/auth.js',
        flags: ['isLoggedIn'],
        calls: ['escapeTag', 'resetLoginNetworkIssueHintState', 'show', 't', 'updateStoredUser'],
        decision: 'skip',
        reason: 'sign-in bookkeeping: the stored user and the login hints'
    },
    {
        file: 'stores/auth.js',
        flags: ['isFriendsLoaded'],
        calls: ['IPCAnnounceStart', 'initWebsocket'],
        decision: 'skip',
        reason: 'the full form runs it harmlessly (the stand-in is already open); nothing it sets depends on the gap'
    },
    {
        file: 'stores/avatar.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'getAvatarHistory', 'preloadOwnAvatars'],
        decision: 'call',
        reason: 'avatar history rows were written during the gap; own avatars change only by upload, and reload when opened',
        forms: BOTH,
        run: async () => {
            const { getAvatarHistory } = await import('../../vrcx-patched/src/coordinators/avatarCoordinator.js');
            await getAvatarHistory();
        }
    },
    {
        file: 'stores/avatarProvider.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'closes a dialog'
    },
    {
        file: 'stores/favorite.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'onLoginStateChanged', 'replaceReactiveObject'],
        decision: 'call',
        reason: 'favourites changed elsewhere during the gap are seen only this way',
        forms: BOTH,
        run: async () => {
            const { initFavorites } = await import('../../vrcx-patched/src/coordinators/favoriteCoordinator.js');
            await initFavorites();
        }
    },
    {
        file: 'stores/feed.js',
        flags: ['isLoggedIn'],
        calls: ['initFeedTable'],
        decision: 'covered',
        reason: "the resync's table reload re-reads the feed"
    },
    {
        file: 'stores/feed.js',
        flags: ['isFavoritesLoaded'],
        calls: ['feedTableLookup'],
        decision: 'covered',
        reason: "the resync's table reload re-reads the feed, without the lookup's config writes"
    },
    {
        file: 'stores/friend.js',
        flags: ['isLoggedIn'],
        calls: [
            'clear',
            'clearGroupInstances',
            'clearInterval',
            'pendingOfflineWorkerFunction',
            'runInitFriendsListFlow'
        ],
        decision: 'covered',
        reason: "the resync's reload: the friends-list flow in the full form, a friends refresh in the desktop form"
    },
    {
        file: 'stores/friend.js',
        flags: ['isFriendsLoaded'],
        calls: ['updateOnlineFriendCounter'],
        decision: 'call',
        reason: 'the online-friend counter; the full form runs the watcher itself',
        forms: DESKTOP,
        run: async () => {
            const { useFriendStore } = await import('../../vrcx-patched/src/stores/friend.js');
            useFriendStore().updateOnlineFriendCounter();
        }
    },
    {
        file: 'stores/gallery.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'tryDeleteOldPrints'],
        decision: 'skip',
        reason: 'housekeeping of old prints, once per sign-in'
    },
    {
        file: 'stores/gameLog/index.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'resets the table state; the table reload re-reads it'
    },
    {
        file: 'stores/gameLog/index.js',
        flags: ['isFavoritesLoaded'],
        calls: ['gameLogTableLookup'],
        decision: 'covered',
        reason: "the resync's table reload re-reads the game log, without the lookup's config writes"
    },
    {
        file: 'stores/gameLog/index.js',
        flags: ['isFriendsLoaded'],
        calls: ['tryLoadPlayerList'],
        decision: 'skip',
        reason: 'the full form runs it, and it returns at once with no game running; the desktop form must never, or the instance state is rebuilt from the database'
    },
    {
        file: 'stores/group.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'initUserGroups'],
        decision: 'call',
        reason: 'groups joined or left during the gap',
        forms: BOTH,
        run: async () => {
            const { initUserGroups } = await import('../../vrcx-patched/src/coordinators/groupCoordinator.js');
            await initUserGroups();
        }
    },
    {
        file: 'stores/instance.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'getInstanceJoinHistory', 'hidePreviousInstancesDialogs'],
        decision: 'call',
        reason: 'join rows were written during the gap',
        forms: BOTH,
        run: async () => {
            const { useInstanceStore } = await import('../../vrcx-patched/src/stores/instance.js');
            await useInstanceStore().getInstanceJoinHistory();
        }
    },
    {
        file: 'stores/invite.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'resets state at sign-out'
    },
    {
        file: 'stores/launch.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'resets state at sign-out'
    },
    {
        file: 'stores/moderation.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'runRefreshPlayerModerationsFlow'],
        decision: 'call',
        reason: 'moderations changed during the gap',
        forms: BOTH,
        run: async () => {
            const { runRefreshPlayerModerationsFlow } =
                await import('../../vrcx-patched/src/coordinators/moderationCoordinator.js');
            await runRefreshPlayerModerationsFlow();
        }
    },
    {
        file: 'stores/notification/index.js',
        flags: ['isLoggedIn'],
        calls: ['initNotifications'],
        decision: 'covered',
        reason: 'the resync calls initNotifications after the table reload'
    },
    {
        file: 'stores/search.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'resets state at sign-out'
    },
    {
        file: 'stores/settings/advanced.js',
        flags: ['isLoggedIn'],
        calls: ['clear'],
        decision: 'skip',
        reason: 'clears a cache at sign-out'
    },
    {
        file: 'stores/settings/appearance.js',
        flags: ['isFriendsLoaded'],
        calls: ['tryInitUserColours'],
        decision: 'skip',
        reason: 'colours are set once per sign-in; refs the reload adds get theirs as they are applied'
    },
    {
        file: 'stores/sharedFeed.js',
        flags: ['isFriendsLoaded', 'isFavoritesLoaded'],
        calls: ['loadSharedFeed'],
        decision: 'call',
        reason: 'the overlay feed; the full form runs the watcher itself',
        forms: DESKTOP,
        run: async () => {
            const { useSharedFeedStore } = await import('../../vrcx-patched/src/stores/sharedFeed.js');
            await useSharedFeedStore().loadSharedFeed();
        }
    },
    {
        file: 'stores/updateLoop.js',
        flags: ['isLoggedIn'],
        calls: [],
        decision: 'skip',
        reason: 'resets the loop timers at sign-in and sign-out'
    },
    {
        file: 'stores/user.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'clearDialogCrumbs'],
        decision: 'skip',
        reason: 'clears state at sign-out'
    },
    {
        file: 'stores/user.js',
        flags: ['isFriendsLoaded'],
        calls: ['getAllGroupMemos', 'getAllUserMemos', 'initUserNotes'],
        decision: 'call',
        reason: 'memos and notes; the full form runs the watcher itself',
        forms: DESKTOP,
        run: async () => {
            const [{ getAllUserMemos, getAllGroupMemos }, { useUserStore }] = await Promise.all([
                import('../../vrcx-patched/src/coordinators/memoCoordinator.js'),
                import('../../vrcx-patched/src/stores/user.js')
            ]);
            await Promise.all([getAllUserMemos(), getAllGroupMemos(), useUserStore().initUserNotes()]);
        }
    },
    {
        file: 'stores/user.js',
        flags: ['isLoggedIn'],
        calls: ['getAllProductPurchases', 'getClientConfig', 'getCosmetics'],
        decision: 'skip',
        reason: 'a gap does not change what the client shows from them; refreshed at the next sign-in'
    },
    {
        file: 'stores/vr.js',
        flags: ['isFriendsLoaded'],
        calls: ['vrInit'],
        decision: 'skip',
        reason: 'the full form runs it harmlessly; nothing it sets depends on the gap'
    },
    {
        file: 'stores/vrcx.js',
        flags: ['isLoggedIn'],
        calls: ['startupLaunchCommand'],
        decision: 'skip',
        reason: 'runs the start-up launch command once'
    },
    {
        file: 'stores/world.js',
        flags: ['isLoggedIn'],
        calls: ['clear', 'preloadOwnWorlds'],
        decision: 'skip',
        reason: 'own worlds change only by upload, and reload when opened'
    },
    {
        file: 'views/Charts/components/MutualFriends.vue',
        flags: ['isFriendsLoaded'],
        calls: ['loadGraphFromDatabase'],
        decision: 'skip',
        reason: "a chart page's own load; it reads again when opened"
    },
    {
        file: 'views/Dashboard/widgets/GameLogWidget.vue',
        flags: ['isLoggedIn'],
        calls: ['loadInitialData'],
        decision: 'skip',
        reason: 'a dashboard widget; it loads again when mounted'
    },
    {
        file: 'views/Layout/MainLayout.vue',
        flags: ['isLoggedIn'],
        calls: ['replace'],
        decision: 'skip',
        reason: 'routes to the login page at sign-out'
    },
    {
        file: 'views/Login/Login.vue',
        flags: ['isLoggedIn'],
        calls: ['postLoginRedirect', 'replace'],
        decision: 'skip',
        reason: 'routes away from the login page at sign-in'
    }
];

/**
 * Runs the loaders marked `call` for a form, one after another. A loader
 * that fails is logged and the rest still run: as at sign-in, one failed
 * list does not stop the others.
 */
export async function runLoginLoaders(form: ResyncForm): Promise<void> {
    for (const loader of LOGIN_LOADERS) {
        if (loader.decision !== 'call' || !loader.forms?.includes(form) || !loader.run) {
            continue;
        }
        try {
            // oxlint-disable-next-line no-await-in-loop -- one at a time, as the sign-in's watchers run them
            await loader.run();
        } catch (err) {
            console.error(`Resync: loader for ${loader.file} (${loader.calls.join(', ')}) failed`, err);
        }
    }
}
