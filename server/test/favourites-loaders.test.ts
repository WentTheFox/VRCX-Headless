/** The favourites refresh takes its loaders from upstream's coordinator and store. */
import { describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
    store: { isFavoriteLoading: false },
    favourites: {
        getLocalFriendFavorites: vi.fn(),
        getLocalWorldFavorites: vi.fn(),
        getLocalAvatarFavorites: vi.fn(),
        refreshFavorites: vi.fn()
    }
}));

vi.mock('../../vrcx-patched/src/coordinators/favoriteCoordinator.js', () => upstream.favourites);
vi.mock('../../vrcx-patched/src/stores/favorite.js', () => ({ useFavoriteStore: () => upstream.store }));

const { loadFavouritesLoaders } = await import('../src/ingest/favourites-refresh.ts');

describe('favourites loaders', () => {
    it("are upstream's, and follow the store's loading flag", async () => {
        const loaders = await loadFavouritesLoaders();
        expect(loaders).toMatchObject(upstream.favourites);
        expect(loaders.isRefreshing()).toBe(false);
        upstream.store.isFavoriteLoading = true;
        expect(loaders.isRefreshing()).toBe(true);
    });
});
