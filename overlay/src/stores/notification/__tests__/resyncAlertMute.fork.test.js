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
const { setResyncing } = await import('../../../shared/utils/resyncState');

function friendOnline() {
    return {
        type: 'Online',
        displayName: `Friend ${Math.random()}`,
        senderUserId: 'usr_friend',
        created_at: new Date().toJSON()
    };
}

describe('notification store alerts while the client resyncs', () => {
    let notificationStore;
    let settings;

    beforeEach(async () => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        notificationStore = useNotificationStore();
        settings = useNotificationsSettingsStore();
        // Let the settings store's initial config load settle before overriding it.
        await new Promise((resolve) => setTimeout(resolve, 0));
        useUserStore().currentUser = { id: 'usr_me', status: 'active' };
        watchState.isFriendsLoaded = true;
        settings.imageNotifications = false;
        settings.desktopToast = 'Always';
        settings.overlayToast = 'Always';
        settings.xsNotifications = true;
        settings.ovrtHudNotifications = true;
        settings.notificationTTS = 'Always';
        vi.spyOn(settings, 'playNotificationAlarm').mockImplementation(() => {});
        vi.spyOn(settings, 'speak').mockImplementation(() => {});
    });

    afterEach(() => {
        setResyncing(false);
        watchState.isFriendsLoaded = false;
    });

    function queueOnline(filters) {
        settings.sharedFeedFilters = {
            ...settings.sharedFeedFilters,
            noty: { ...settings.sharedFeedFilters.noty, Online: filters.noty },
            desktop: { ...settings.sharedFeedFilters.desktop, Online: filters.noty },
            alarm: { ...settings.sharedFeedFilters.alarm, Online: filters.alarm }
        };
        notificationStore.queueNotificationNoty(friendOnline());
    }

    function expectNoAlerts() {
        expect(settings.playNotificationAlarm).not.toHaveBeenCalled();
        expect(flashWindow).not.toHaveBeenCalled();
        expect(settings.speak).not.toHaveBeenCalled();
        for (const sink of Object.values(dispatch)) {
            expect(sink).not.toHaveBeenCalled();
        }
    }

    it('raises no toast, overlay alert or speech from playNoty while resyncing', async () => {
        setResyncing(true);
        notificationStore.playNoty(friendOnline(), { overlay: true, desktop: true });
        await Promise.resolve();
        expectNoAlerts();
    });

    it('raises no alarm or window flash from playNotyAlarm while resyncing', () => {
        setResyncing(true);
        queueOnline({ noty: 'Off', alarm: 'On' });
        expectNoAlerts();
    });

    it('raises alerts as before once the flag is clear', async () => {
        notificationStore.playNoty(friendOnline(), { overlay: true, desktop: true });
        await vi.waitFor(() => expect(settings.speak).toHaveBeenCalledTimes(1));
        expect(dispatch.displayDesktopToast).toHaveBeenCalledTimes(1);
        expect(dispatch.displayXSNotification).toHaveBeenCalledTimes(1);
        expect(dispatch.displayOvrtNotification).toHaveBeenCalledTimes(1);
    });

    it('sounds the alarm as before once the flag is clear', () => {
        queueOnline({ noty: 'Off', alarm: 'On' });
        expect(settings.playNotificationAlarm).toHaveBeenCalledTimes(1);
        expect(flashWindow).toHaveBeenCalledTimes(1);
    });
});
