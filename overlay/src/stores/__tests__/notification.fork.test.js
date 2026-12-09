import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../services/database', () => ({
    database: {
        getJoinCount: vi.fn(),
        addNotificationToDatabase: vi.fn(),
        addNotificationV2ToDatabase: vi.fn(),
        updateNotificationExpired: vi.fn(),
        seenNotificationV2: vi.fn(),
        addFriendLogHistory: vi.fn(),
        recordNotificationDelivery: vi.fn(() => Promise.resolve()),
        getAllUserMemos: vi.fn(() => Promise.resolve([])),
        upgradeDatabaseVersion: vi.fn(() => Promise.resolve())
    },
    dbVars: {
        maxTableSize: 1000
    }
}));

vi.mock('../../api', () => ({
    friendRequest: {},
    instanceRequest: {
        getInstance: vi.fn()
    },
    notificationRequest: {
        sendInvite: vi.fn(() => Promise.resolve({})),
        hideNotification: vi.fn(() => Promise.resolve({})),
        getNotifications: vi.fn(() => Promise.resolve({ json: [] })),
        getNotificationsV2: vi.fn(() => Promise.resolve({ json: [] })),
        getHiddenFriendRequests: vi.fn(() => Promise.resolve({ json: [] }))
    },
    queryRequest: {
        fetch: vi.fn()
    }
}));
vi.mock('@/plugins', () => ({
    i18n: {
        global: {
            t: vi.fn((key) => key)
        }
    },
    loadLocalizedStrings: vi.fn(() => Promise.resolve())
}));
vi.mock('vue-i18n', () => ({
    useI18n: () => ({
        t: vi.fn((key) => key),
        locale: ref('en')
    })
}));
vi.mock('../../services/config', () => ({
    default: {
        getBool: vi.fn((key, defaultValue) => {
            if (key === 'VRCX_autoDeclineFriendRequests') {
                return Promise.resolve(true);
            }
            return Promise.resolve(defaultValue);
        }),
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
vi.mock('../ui', () => ({
    useUiStore: () => ({
        notifyMenu: vi.fn(),
        removeNotify: vi.fn()
    })
}));
import { ref } from 'vue';
vi.mock('vue-router', () => ({
    useRouter: () => ({
        currentRoute: ref({
            name: 'test'
        })
    })
}));
vi.mock('../../plugins/router', () => ({
    router: {
        currentRoute: ref({
            name: 'test'
        }),
        push: vi.fn(),
        replace: vi.fn()
    }
}));
vi.mock('../../shared/utils', async () => {
    const actual = await vi.importActual('../../shared/utils');

    return {
        ...(actual ?? {}),
        loadLocalizedStrings: vi.fn(() => Promise.resolve())
    };
});

const { database } = await import('../../services/database');
const { notificationRequest } = await import('../../api');

const { useNotificationStore } = await import('../notification');
const { useUserStore } = await import('../user');
const { useLocationStore } = await import('../location');
const { useFriendStore } = await import('../friend');
const { queryRequest } = await import('../../api');
const { setTempAutoAcceptEnabled, setTempAutoAcceptUserIds } = await import('../../shared/utils/tempAutoAccept');

describe('notification store - temporary auto-accept from specific friends', () => {
    const request = (senderUserId) => ({
        id: `not_${senderUserId}`,
        type: 'requestInvite',
        senderUserId,
        senderUsername: 'Someone'
    });
    let notificationStore;

    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        notificationStore = useNotificationStore();
        useUserStore().currentUser = { id: 'usr_me', status: 'busy' };
        useLocationStore().lastLocation.location = 'wrld_x:123';
        vi.mocked(queryRequest.fetch).mockResolvedValue({ ref: { name: 'World' } });
        setTempAutoAcceptEnabled(false);
        setTempAutoAcceptUserIds([]);
    });

    const receive = (senderUserId) => {
        const ref = request(senderUserId);
        notificationStore.handlePipelineNotification({ json: ref, params: { notificationId: ref.id } });
    };

    it('does nothing for a friend who is not listed (mode Off)', async () => {
        setTempAutoAcceptEnabled(true);
        setTempAutoAcceptUserIds(['usr_listed']);
        receive('usr_other');
        await Promise.resolve();
        expect(queryRequest.fetch).not.toHaveBeenCalled();
    });

    it('invites a listed friend even though the saved mode is Off', async () => {
        setTempAutoAcceptEnabled(true);
        setTempAutoAcceptUserIds(['usr_listed']);
        receive('usr_listed');
        await vi.waitFor(() => {
            expect(notificationRequest.sendInvite).toHaveBeenCalledWith(
                expect.objectContaining({ worldId: 'wrld_x:123', rsvp: true }),
                'usr_listed'
            );
        });
    });

    it('does nothing once switched off again', async () => {
        setTempAutoAcceptUserIds(['usr_listed']);
        receive('usr_listed');
        await Promise.resolve();
        expect(queryRequest.fetch).not.toHaveBeenCalled();
    });
});

describe('notification store - imported ignored friend requests', () => {
    const ignored = {
        id: 'frq_old',
        type: 'friendRequest',
        senderUserId: 'usr_sender',
        senderUsername: 'Sender',
        created_at: '2024-12-05T19:20:11.291Z'
    };
    let notificationStore;

    beforeEach(() => {
        setActivePinia(createPinia());
        vi.clearAllMocks();
        notificationStore = useNotificationStore();
        useUserStore().currentUser = { id: 'usr_me', status: 'busy' };
        vi.mocked(notificationRequest.getHiddenFriendRequests).mockResolvedValue({ json: [ignored] });
    });

    it('logs a PendingFriendRequestImport entry with the request received time, once', async () => {
        await notificationStore.refreshNotifications();
        await notificationStore.refreshNotifications();
        expect(database.addFriendLogHistory).toHaveBeenCalledTimes(1);
        expect(database.addFriendLogHistory).toHaveBeenCalledWith({
            created_at: '2024-12-05T19:20:11.291Z',
            type: 'PendingFriendRequestImport',
            userId: 'usr_sender',
            displayName: 'Sender'
        });
    });

    it('skips senders who are already friends', async () => {
        useFriendStore().friends.set('usr_sender', {});
        await notificationStore.refreshNotifications();
        expect(database.addFriendLogHistory).not.toHaveBeenCalled();
    });
});
