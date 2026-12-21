/**
 * Keeps the server's copy of the user's favourites current when a client
 * changes them. The server acts on favourites (auto-accept reads the local
 * favourite friends; `localFavoriteFriendsGroups` selects them), but they
 * are not published as objects: after a client's write to a local favourites
 * table the server re-runs that table's loader, and after a client's change
 * to the VRChat favourites it re-runs upstream's refresh.
 *
 * Each re-run waits until changes have stopped for a while, so a burst of
 * edits (a group cleared one friend at a time) costs one reload. Upstream's
 * refresh returns at once while one is already running, and that one may
 * have fetched before the latest change, so the re-run waits for it instead.
 */
import { dbManifestEntry, type FavouritesTable } from '../../../shared/protocol/db-manifest.ts';
import { log } from '../log.ts';
import { runAsServer } from '../rpc-caller.ts';
import type {
    GetLocalAvatarFavorites,
    GetLocalFriendFavorites,
    GetLocalWorldFavorites,
    RefreshFavorites
} from '../upstream/favorites.d.ts';

export const FAVOURITES_DEBOUNCE_MS = 2_000;

export type FavouritesLoaders = {
    getLocalFriendFavorites: GetLocalFriendFavorites;
    getLocalWorldFavorites: GetLocalWorldFavorites;
    getLocalAvatarFavorites: GetLocalAvatarFavorites;
    refreshFavorites: RefreshFavorites;
    /** Whether upstream's refresh is running, which makes another call to it do nothing. */
    isRefreshing: () => boolean;
};

type Target = FavouritesTable | 'remote';

const LOADER: Record<Target, Exclude<keyof FavouritesLoaders, 'isRefreshing'>> = {
    friend: 'getLocalFriendFavorites',
    world: 'getLocalWorldFavorites',
    avatar: 'getLocalAvatarFavorites',
    remote: 'refreshFavorites'
};

export function createFavouritesRefresh(
    loaders: FavouritesLoaders,
    { debounceMs = FAVOURITES_DEBOUNCE_MS }: { debounceMs?: number } = {}
) {
    const timers = new Map<Target, ReturnType<typeof setTimeout>>();

    function schedule(target: Target) {
        clearTimeout(timers.get(target));
        const timer = setTimeout(() => {
            timers.delete(target);
            if (target === 'remote' && loaders.isRefreshing()) {
                schedule(target);
                return;
            }
            const name = LOADER[target];
            void runAsServer(() =>
                Promise.resolve()
                    .then(() => loaders[name]())
                    .catch((err) =>
                        log.warn('Could not reload favourites after a client changed them', {
                            loader: name,
                            message: err instanceof Error ? err.message : String(err)
                        })
                    )
            );
        }, debounceMs);
        timer.unref?.();
        timers.set(target, timer);
    }

    return {
        /** A client's database write succeeded; reloads its table if it is a local favourites table. */
        noteDatabaseWrite(method: string) {
            const table = dbManifestEntry(method)?.favourites;
            if (table) {
                schedule(table);
            }
        },
        /** A client changed the user's VRChat favourites. */
        noteRemoteChange() {
            schedule('remote');
        },
        stop() {
            for (const timer of timers.values()) {
                clearTimeout(timer);
            }
            timers.clear();
        }
    };
}

export type FavouritesRefresh = ReturnType<typeof createFavouritesRefresh>;

let installed: FavouritesRefresh | null = null;

/** Makes `refresh` the one the RPC dispatcher and the REST observer report to. */
export function installFavouritesRefresh(refresh: FavouritesRefresh | null) {
    installed?.stop();
    installed = refresh;
}

/** Reports a client's successful database write, by method name. */
export function noteFavouritesWrite(method: string) {
    installed?.noteDatabaseWrite(method);
}

/** Reports a client's change to the user's VRChat favourites. */
export function noteFavouritesRemoteChange() {
    installed?.noteRemoteChange();
}

/** Upstream's loaders, once the server's stores exist. */
export async function loadFavouritesLoaders(): Promise<FavouritesLoaders> {
    const favourites = await import('../../../vrcx-patched/src/coordinators/favoriteCoordinator.js');
    const { useFavoriteStore } = await import('../../../vrcx-patched/src/stores/favorite.js');
    const store = useFavoriteStore();
    return {
        isRefreshing: () => store.isFavoriteLoading === true,
        getLocalFriendFavorites: favourites.getLocalFriendFavorites,
        getLocalWorldFavorites: favourites.getLocalWorldFavorites,
        getLocalAvatarFavorites: favourites.getLocalAvatarFavorites,
        refreshFavorites: favourites.refreshFavorites
    };
}
