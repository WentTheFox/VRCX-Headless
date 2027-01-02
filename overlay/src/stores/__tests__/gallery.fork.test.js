/**
 * Fork (VRCX-Headless): the old-print clean-up runs on the server only. In an
 * app attached to a server it still refreshes the prints and their
 * favourites, and deletes nothing; anywhere else it is upstream's.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

const mocks = vi.hoisted(() => ({
    serverAttached: false,
    watchState: null,
    getPrints: vi.fn(),
    deletePrint: vi.fn(),
    getPrintFavorites: vi.fn(),
    toast: { dismiss: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() }
}));

vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));
vi.mock('../../api', () => ({
    inventoryRequest: {},
    queryRequest: {},
    vrcPlusIconRequest: {},
    vrcPlusImageRequest: { getPrints: mocks.getPrints, deletePrint: mocks.deletePrint }
}));
vi.mock('../../services/appConfig', () => ({ AppDebug: { errorNoty: null } }));
vi.mock('../../coordinators/imageUploadCoordinator', () => ({ handleImageUploadInput: vi.fn() }));
vi.mock('../../plugins/router', () => ({ router: {} }));
vi.mock('../settings/advanced', () => ({ useAdvancedSettingsStore: () => ({ autoDeleteOldPrints: true }) }));
vi.mock('../auth', () => ({
    useAuthStore: () => ({ cachedPermissions: { maxUserPrints: 4 }, getPermissions: async () => {} })
}));
vi.mock('../modal', () => ({ useModalStore: () => ({}) }));
vi.mock('../../services/watchState', async () => {
    const { reactive: makeReactive } = await import('vue');
    mocks.watchState = makeReactive({ isLoggedIn: false });
    return { watchState: mocks.watchState };
});
vi.mock('../../services/database', () => ({ database: { getPrintFavorites: mocks.getPrintFavorites } }));
vi.mock('../../services/config', () => ({
    default: { getBool: vi.fn(async (_k, d) => d), getString: vi.fn(async (_k, d) => d), setBool: vi.fn() }
}));
vi.mock('../../shared/utils/serverAttached', () => ({ isServerAttached: () => mocks.serverAttached }));

import { useGalleryStore } from '../gallery';

const PRINTS = Array.from({ length: 5 }, (_, i) => ({ id: `prnt_${i}`, timestamp: `2026-12-0${i + 1}T00:00:00Z` }));

async function signIn() {
    mocks.watchState.isLoggedIn = true;
    await nextTick();
    await vi.waitFor(() => expect(mocks.getPrints).toHaveBeenCalledTimes(mocks.serverAttached ? 1 : 2));
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('old-print clean-up', () => {
    let store;

    beforeEach(() => {
        setActivePinia(createPinia());
        mocks.getPrints.mockResolvedValue({ json: PRINTS.map((print) => ({ ...print })) });
        mocks.getPrintFavorites.mockResolvedValue([]);
        mocks.deletePrint.mockResolvedValue({});
        store = useGalleryStore();
    });

    afterEach(() => {
        // Its sign-in watcher would otherwise run again in the next test.
        store.$dispose();
        mocks.watchState.isLoggedIn = false;
        vi.clearAllMocks();
    });

    test('attached to a server: refreshes the prints and favourites and deletes nothing', async () => {
        mocks.serverAttached = true;
        await signIn();
        expect(mocks.getPrints).toHaveBeenCalledTimes(1);
        expect(mocks.getPrintFavorites).toHaveBeenCalledTimes(1);
        expect(mocks.deletePrint).not.toHaveBeenCalled();
    });

    test("anywhere else: upstream's clean-up deletes the oldest prints", async () => {
        mocks.serverAttached = false;
        await signIn();
        expect(mocks.getPrintFavorites).toHaveBeenCalledTimes(1);
        // A limit of 4 keeps 2 free: of 5 prints the 3 oldest go.
        expect(mocks.deletePrint.mock.calls.map(([id]) => id)).toEqual(['prnt_0', 'prnt_1', 'prnt_2']);
    });
});
