/**
 * A client's change to the favourites makes the server reload its own copy
 * once, after the changes stop.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFavouritesRefresh,
    FAVOURITES_DEBOUNCE_MS,
    installFavouritesRefresh,
    noteFavouritesWrite
} from '../src/ingest/favourites-refresh.ts';
import { installRestObserver, observeResponse } from '../src/ingest/rest-observer.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';

const API = 'https://api.vrchat.cloud/api/1';
const ME = 'usr_00000000-0000-4000-8000-00000000000a';

function loaders() {
    return {
        getLocalFriendFavorites: vi.fn(async () => {}),
        getLocalWorldFavorites: vi.fn(async () => {}),
        getLocalAvatarFavorites: vi.fn(async () => {}),
        refreshFavorites: vi.fn(),
        isRefreshing: vi.fn(() => false)
    };
}

let savedDebug: unknown;
beforeAll(() => {
    savedDebug = globalThis.$debug;
    globalThis.$debug = { endpointDomain: API };
});
afterAll(() => {
    globalThis.$debug = savedDebug;
});

describe('favourites refresh', () => {
    let fns: ReturnType<typeof loaders>;
    let uninstallObserver: () => void;

    beforeEach(() => {
        vi.useFakeTimers();
        fns = loaders();
        installFavouritesRefresh(createFavouritesRefresh(fns));
        uninstallObserver = installRestObserver({ currentUserId: () => ME });
    });
    afterEach(() => {
        installFavouritesRefresh(null);
        uninstallObserver();
        vi.useRealTimers();
    });

    const ok = { Item1: 200, Item2: '{}' };

    it.each([
        ['PUT', `favorite/group/friend/group_1/${ME}`],
        ['DELETE', `favorite/group/friend/group_1/${ME}`],
        ['POST', 'favorites'],
        ['DELETE', 'favorites/fvrt_1']
    ])("re-runs refreshFavorites once after a client's %s %s", async (method, route) => {
        runAsRpcClient('desk-0001', () => {
            observeResponse({ method }, `${API}/${route}`, ok, true);
            observeResponse({ method }, `${API}/${route}`, ok, true);
        });
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS - 1);
        expect(fns.refreshFavorites).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(fns.refreshFavorites).toHaveBeenCalledTimes(1);
    });

    it('waits for a refresh already running, which may predate the change, then runs its own', async () => {
        fns.isRefreshing.mockReturnValue(true);
        runAsRpcClient('desk-0001', () => observeResponse({ method: 'POST' }, `${API}/favorites`, ok, true));
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS * 3);
        expect(fns.refreshFavorites).not.toHaveBeenCalled();
        fns.isRefreshing.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS);
        expect(fns.refreshFavorites).toHaveBeenCalledTimes(1);
    });

    it("does not re-run for the server's own favourites change", async () => {
        observeResponse({ method: 'PUT' }, `${API}/favorite/group/friend/group_1/${ME}`, ok, true);
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS * 2);
        expect(fns.refreshFavorites).not.toHaveBeenCalled();
    });

    it('re-runs the matching loader once after writes to a local favourites table', async () => {
        noteFavouritesWrite('addFriendToLocalFavorites');
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS / 2);
        noteFavouritesWrite('removeFriendFromLocalFavorites');
        noteFavouritesWrite('renameWorldFavoriteGroup');
        noteFavouritesWrite('deleteAvatarFavoriteGroup');
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS);
        expect(fns.getLocalFriendFavorites).toHaveBeenCalledTimes(1);
        expect(fns.getLocalWorldFavorites).toHaveBeenCalledTimes(1);
        expect(fns.getLocalAvatarFavorites).toHaveBeenCalledTimes(1);
        expect(fns.refreshFavorites).not.toHaveBeenCalled();
    });

    it('ignores writes to other tables', async () => {
        noteFavouritesWrite('setUserMemo');
        noteFavouritesWrite('addPrintToFavorites');
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS * 2);
        for (const fn of [
            fns.getLocalFriendFavorites,
            fns.getLocalWorldFavorites,
            fns.getLocalAvatarFavorites,
            fns.refreshFavorites
        ]) {
            expect(fn).not.toHaveBeenCalled();
        }
    });

    it('keeps a failing loader to a log line', async () => {
        fns.getLocalFriendFavorites.mockRejectedValueOnce(new Error('store broke'));
        noteFavouritesWrite('addFriendToLocalFavorites');
        await vi.advanceTimersByTimeAsync(FAVOURITES_DEBOUNCE_MS);
        expect(fns.getLocalFriendFavorites).toHaveBeenCalledTimes(1);
    });
});
