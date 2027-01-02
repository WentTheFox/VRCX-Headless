import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';

const dispatch = vi.hoisted(() => ({
    notySaveImage: vi.fn(() => Promise.resolve('')),
    displayDesktopToast: vi.fn(),
    displayOverlayNotification: vi.fn(),
    displayXSNotification: vi.fn(),
    displayOvrtNotification: vi.fn()
}));
const flashWindow = vi.hoisted(() => vi.fn());

vi.mock('../overlayDispatch', () => ({ createOverlayDispatch: () => dispatch }));
vi.mock('../../../shared/utils/base/ui', async () => ({
    ...(await vi.importActual('../../../shared/utils/base/ui')),
    flashWindow
}));
vi.mock('../../../services/database', () => ({
    database: {
        getJoinCount: vi.fn(),
        addNotificationToDatabase: vi.fn(),
        addNotificationV2ToDatabase: vi.fn(),
        updateNotificationExpired: vi.fn(),
        seenNotificationV2: vi.fn(),
        recordNotificationDelivery: vi.fn(() => Promise.resolve()),
        getAllUserMemos: vi.fn(() => Promise.resolve([])),
        getAllGroupMemos: vi.fn(() => Promise.resolve([]))
    },
    dbVars: { maxTableSize: 1000 }
}));
vi.mock('../../../api', () => ({
    friendRequest: {},
    instanceRequest: { getInstance: vi.fn() },
    notificationRequest: {
        hideNotification: vi.fn(() => Promise.resolve({})),
        getNotifications: vi.fn(() => Promise.resolve({ json: [] })),
        getNotificationsV2: vi.fn(() => Promise.resolve({ json: [] })),
        getHiddenFriendRequests: vi.fn(() => Promise.resolve({ json: [] }))
    },
    queryRequest: { fetch: vi.fn() }
}));
vi.mock('@/plugins', () => ({
    i18n: { global: { t: vi.fn((key) => key) } },
    loadLocalizedStrings: vi.fn(() => Promise.resolve())
}));
vi.mock('vue-i18n', () => ({
    useI18n: () => ({ t: vi.fn((key) => key), locale: ref('en') })
}));
vi.mock('../../../services/config', () => ({
    default: {
        getBool: vi.fn((_key, defaultValue) => Promise.resolve(defaultValue)),
        getInt: vi.fn((_key, defaultValue) => Promise.resolve(defaultValue)),
        getFloat: vi.fn((_key, defaultValue) => Promise.resolve(defaultValue)),
        getString: vi.fn((_key, defaultValue) => Promise.resolve(defaultValue)),
        setBool: vi.fn(),
        setInt: vi.fn(),
        setFloat: vi.fn(),
        setString: vi.fn(),
        remove: vi.fn(() => Promise.resolve())
    }
}));
vi.mock('../../ui', () => ({
    useUiStore: () => ({ notifyMenu: vi.fn(), removeNotify: vi.fn() })
}));
vi.mock('vue-router', () => ({
    useRouter: () => ({ currentRoute: ref({ name: 'test' }) })
}));
vi.mock('../../../plugins/router', () => ({
    router: { currentRoute: ref({ name: 'test' }), push: vi.fn(), replace: vi.fn() }
}));

const { useNotificationStore } = await import('..');
const { useNotificationsSettingsStore } = await import('../../settings/notifications');
const { useUserStore } = await import('../../user');
const { watchState } = await import('../../../services/watchState');

function invite() {
    return {
        type: 'invite',
        senderUsername: `Friend ${Math.random()}`,
        senderUserId: 'usr_friend',
        message: 'hi',
        created_at: new Date().toJSON()
    };
}

describe('persistent notifications', () => {
    let notificationStore;
    let settings;
    const linux = globalThis.LINUX;

    beforeEach(async () => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        notificationStore = useNotificationStore();
        settings = useNotificationsSettingsStore();
        await new Promise((resolve) => setTimeout(resolve, 0));
        useUserStore().currentUser = { id: 'usr_me', status: 'active' };
        watchState.isFriendsLoaded = true;
        settings.imageNotifications = false;
        settings.desktopToast = 'Always';
        vi.spyOn(settings, 'playNotificationAlarm').mockImplementation(() => {});
        // after the stores exist: their setup would otherwise look for Electron
        globalThis.LINUX = true;
    });

    afterEach(() => {
        globalThis.LINUX = linux;
        watchState.isFriendsLoaded = false;
    });

    function filters({ desktop, alarm, persistent }) {
        settings.sharedFeedFilters = {
            ...settings.sharedFeedFilters,
            noty: { ...settings.sharedFeedFilters.noty, invite: 'Off' },
            desktop: { ...settings.sharedFeedFilters.desktop, invite: desktop },
            alarm: { ...settings.sharedFeedFilters.alarm, invite: alarm },
            persistent: { ...settings.sharedFeedFilters.persistent, invite: persistent }
        };
    }

    const persistentFlags = () => dispatch.displayDesktopToast.mock.calls.map((call) => Boolean(call[3]));

    it('replaces the desktop toast, without an alarm, even in Do Not Disturb', async () => {
        filters({ desktop: 'On', alarm: 'Off', persistent: 'On' });
        notificationStore.queueNotificationNoty(invite());
        await vi.waitFor(() => expect(persistentFlags()).toEqual([true]));
        expect(settings.playNotificationAlarm).not.toHaveBeenCalled();

        dispatch.displayDesktopToast.mockClear();
        useUserStore().currentUser = { id: 'usr_me', status: 'busy' };
        notificationStore.queueNotificationNoty(invite());
        await vi.waitFor(() => expect(persistentFlags()).toEqual([true]));
    });

    it('is shown with every other filter off', async () => {
        filters({ desktop: 'Off', alarm: 'Off', persistent: 'On' });
        notificationStore.queueNotificationNoty(invite());
        await vi.waitFor(() => expect(persistentFlags()).toEqual([true]));
    });

    it('is not raised by a repeating alarm alone', async () => {
        settings.notificationAlarmRepeat = true;
        filters({ desktop: 'On', alarm: 'On', persistent: 'Off' });
        notificationStore.queueNotificationNoty(invite());
        await vi.waitFor(() => expect(persistentFlags()).toEqual([false]));
        expect(settings.playNotificationAlarm).toHaveBeenCalled();
    });

    it.each([
        [true, 'On'],
        [false, 'Off']
    ])('a stored value without the filter: Repeat Alarm %s starts it %s', async (repeat, expected) => {
        const config = (await import('../../../services/config')).default;
        const stored = JSON.parse(JSON.stringify(settings.sharedFeedFilters));
        delete stored.persistent;
        stored.alarm.invite = 'On';
        config.getString.mockImplementation((key, fallback) =>
            Promise.resolve(key === 'sharedFeedFilters' ? JSON.stringify(stored) : fallback)
        );
        config.getBool.mockImplementation((key, fallback) =>
            Promise.resolve(key === 'VRCX_notificationAlarmRepeat' ? repeat : fallback)
        );
        // as in the outer set-up: a new store must not look for Electron
        globalThis.LINUX = linux;
        setActivePinia(createPinia());
        const fresh = useNotificationsSettingsStore();
        await vi.waitFor(() => expect(fresh.sharedFeedFilters.persistent?.invite).toBe(expected));
    });
});
