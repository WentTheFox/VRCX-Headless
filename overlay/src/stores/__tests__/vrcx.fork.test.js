import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

// The automatic VRChat settings backup: only a desktop shell takes it, and
// the shared last-backup date moves only once a backup is stored. A failed
// one is retried hourly, but its error is shown at most once a day.

const mocks = vi.hoisted(() => ({
    config: new Map(),
    canAddVrcBackup: vi.fn(() => true),
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
    emptyStore: () => new Proxy({}, { get: () => vi.fn() })
}));

vi.mock('../../services/config', () => ({
    default: {
        getString: vi.fn(async (key, defaultValue = '') => mocks.config.get(key) ?? defaultValue),
        setString: vi.fn(async (key, value) => {
            mocks.config.set(key, value);
        }),
        getInt: vi.fn(async (_key, defaultValue = 0) => defaultValue),
        getBool: vi.fn(async (_key, defaultValue = false) => defaultValue),
        setInt: vi.fn(async () => {}),
        setBool: vi.fn(async () => {})
    }
}));

vi.mock('../../shared/utils/vrcBackup', async (importOriginal) => ({
    ...(await importOriginal()),
    canAddVrcBackup: (...args) => mocks.canAddVrcBackup(...args)
}));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));

vi.mock('vue-sonner', () => ({ toast: mocks.toast }));

vi.mock('../settings/advanced', () => ({ useAdvancedSettingsStore: () => mocks.emptyStore() }));
vi.mock('../avatarProvider', () => ({ useAvatarProviderStore: () => mocks.emptyStore() }));
vi.mock('../favorite', () => ({ useFavoriteStore: () => mocks.emptyStore() }));
vi.mock('../gameLog', () => ({ useGameLogStore: () => mocks.emptyStore() }));
vi.mock('../game', () => ({ useGameStore: () => mocks.emptyStore() }));
vi.mock('../location', () => ({ useLocationStore: () => mocks.emptyStore() }));
vi.mock('../modal', () => ({ useModalStore: () => mocks.emptyStore() }));
vi.mock('../notification', () => ({ useNotificationStore: () => mocks.emptyStore() }));
vi.mock('../photon', () => ({ usePhotonStore: () => mocks.emptyStore() }));
vi.mock('../search', () => ({ useSearchStore: () => mocks.emptyStore() }));
vi.mock('../updateLoop', () => ({ useUpdateLoopStore: () => mocks.emptyStore() }));
vi.mock('../user', () => ({ useUserStore: () => mocks.emptyStore() }));

vi.mock('../../coordinators/favoriteCoordinator', () => ({
    addLocalWorldFavorite: vi.fn(),
    addLocalAvatarFavorite: vi.fn()
}));
vi.mock('../../coordinators/groupCoordinator', () => ({ showGroupDialog: vi.fn() }));
vi.mock('../../coordinators/worldCoordinator', () => ({ showWorldDialog: vi.fn() }));
vi.mock('../../coordinators/avatarCoordinator', () => ({
    showAvatarDialog: vi.fn(),
    selectAvatarWithConfirmation: vi.fn(),
    selectAvatarWithoutConfirmation: vi.fn()
}));
vi.mock('../../coordinators/userCoordinator', () => ({ showUserDialog: vi.fn(), addCustomTag: vi.fn() }));
vi.mock('../../coordinators/vrcxCoordinator', () => ({ clearVRCXCache: vi.fn() }));
vi.mock('../../coordinators/searchIndexCoordinator', () => ({ resetSearchIndexOnLogin: () => {} }));
vi.mock('../../api', () => ({ avatarRequest: {}, queryRequest: {} }));
vi.mock('../../services/database', () => ({ database: {} }));

import { useVrcxStore } from '../vrcx';

const DATE_KEY = 'VRCX_VRChatRegistryLastBackupDate';
const BACKUPS_KEY = 'VRCX_VRChatRegistryBackups';

describe('tryAutoBackupVrcRegistry', () => {
    let savedAppApi;
    let savedStorage;
    let store;

    beforeEach(() => {
        savedAppApi = globalThis.AppApi;
        savedStorage = globalThis.VRCXStorage;
        const machine = new Map();
        globalThis.VRCXStorage = {
            Get: vi.fn(async (key) => machine.get(key) ?? ''),
            Set: vi.fn(async (key, value) => {
                machine.set(key, value);
            })
        };
        mocks.toast.error.mockClear();
        const appApi = {
            GetVRChatRegistry: vi.fn().mockResolvedValue({ key: 'value' }),
            GetVRChatRegistryJson: vi.fn().mockResolvedValue('{"key":"value"}'),
            ReadConfigFile: vi.fn().mockResolvedValue('')
        };
        // Anything else the store's start-up reaches answers nothing.
        globalThis.AppApi = new Proxy(appApi, {
            get: (target, key) => (key in target ? target[key] : async () => '')
        });
        mocks.config.clear();
        mocks.canAddVrcBackup.mockReturnValue(true);
        setActivePinia(createPinia());
        store = useVrcxStore();
    });

    afterEach(() => {
        vi.useRealTimers();
        globalThis.AppApi = savedAppApi;
        globalThis.VRCXStorage = savedStorage;
        globalThis.LINUX = false;
        globalThis.WINDOWS = true;
    });

    test('does nothing outside a desktop shell, and moves no date', async () => {
        globalThis.LINUX = false;
        globalThis.WINDOWS = false;

        await store.tryAutoBackupVrcRegistry();

        expect(mocks.config.has(DATE_KEY)).toBe(false);
        expect(mocks.config.has(BACKUPS_KEY)).toBe(false);
        expect(globalThis.AppApi.GetVRChatRegistryJson).not.toHaveBeenCalled();
    });

    test('moves no date when the backup is refused', async () => {
        globalThis.LINUX = true;
        globalThis.WINDOWS = false;
        mocks.canAddVrcBackup.mockReturnValue(false);

        await store.tryAutoBackupVrcRegistry();

        expect(mocks.config.has(DATE_KEY)).toBe(false);
        expect(JSON.parse(mocks.config.get(BACKUPS_KEY))).toEqual([]);
    });

    test('moves no date when the registry cannot be read', async () => {
        globalThis.LINUX = true;
        globalThis.WINDOWS = false;
        globalThis.AppApi.GetVRChatRegistryJson.mockRejectedValue(new Error('no registry'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        await store.tryAutoBackupVrcRegistry();

        expect(mocks.config.has(DATE_KEY)).toBe(false);
        error.mockRestore();
    });

    test('stores the backup, then moves the date', async () => {
        globalThis.LINUX = true;
        globalThis.WINDOWS = false;

        await store.tryAutoBackupVrcRegistry();

        const backups = JSON.parse(mocks.config.get(BACKUPS_KEY));
        expect(backups).toHaveLength(1);
        expect(backups[0]).toMatchObject({ auto: true, data: { key: 'value' } });
        expect(mocks.config.get(DATE_KEY)).toBeTruthy();
    });

    test("shows a refused automatic backup's error at most once a day, and retries each time", async () => {
        globalThis.LINUX = true;
        globalThis.WINDOWS = false;
        mocks.canAddVrcBackup.mockReturnValue(false);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 11, 10, 12));

        await store.tryAutoBackupVrcRegistry();
        vi.setSystemTime(Date.UTC(2026, 11, 10, 13));
        await store.tryAutoBackupVrcRegistry();
        expect(globalThis.AppApi.GetVRChatRegistryJson).toHaveBeenCalledTimes(2);
        expect(mocks.toast.error).toHaveBeenCalledOnce();

        vi.setSystemTime(Date.UTC(2026, 11, 11, 12, 1));
        await store.tryAutoBackupVrcRegistry();
        expect(mocks.toast.error).toHaveBeenCalledTimes(2);
        expect(mocks.config.has(DATE_KEY)).toBe(false);
    });

    test("always shows a manual backup's error", async () => {
        globalThis.WINDOWS = false;
        mocks.canAddVrcBackup.mockReturnValue(false);

        await store.backupVrcRegistry('Manual', false);
        await store.backupVrcRegistry('Manual', false);

        expect(mocks.toast.error).toHaveBeenCalledTimes(2);
    });
});
