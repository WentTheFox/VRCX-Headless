import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ref } from 'vue';
import { useUserDialogCommands } from '../useUserDialogCommands';

// Mock external modules
vi.mock('../../../../api', () => ({
    favoriteRequest: {
        deleteFavorite: vi.fn()
    },
    friendRequest: {
        sendFriendRequest: vi.fn(),
        cancelFriendRequest: vi.fn(),
        deleteFriend: vi.fn()
    },
    miscRequest: {
        reportUser: vi.fn()
    },
    notificationRequest: {
        sendRequestInvite: vi.fn(() => Promise.resolve({})),
        sendInvite: vi.fn(() => Promise.resolve({})),
        acceptFriendRequestNotification: vi.fn(() => Promise.resolve({})),
        hideNotification: vi.fn(() => Promise.resolve({}))
    },
    playerModerationRequest: {
        sendPlayerModeration: vi.fn(),
        deletePlayerModeration: vi.fn()
    },
    worldRequest: {}
}));

vi.mock('../../../../shared/utils', () => ({
    copyToClipboard: vi.fn(),
    parseLocation: vi.fn(() => ({ worldId: 'wrld_test', tag: 'wrld_test~123' }))
}));

vi.mock('../../../../services/database', () => ({
    database: {
        addFriendLogHistory: vi.fn()
    }
}));

vi.mock('../../../../composables/useRecentActions', () => ({
    recordRecentAction: vi.fn(),
    useRecentActions: () => ({
        isRecentAction: vi.fn(() => false)
    })
}));

// Import mocks after vi.mock
const { friendRequest, notificationRequest } = await import('../../../../api');
const { database } = await import('../../../../services/database');

function createMockUserDialog() {
    return ref({
        visible: true,
        id: 'usr_test123',
        ref: {
            displayName: 'TestUser',
            currentAvatarImageUrl: 'https://example.com/avatar.png',
            fallbackAvatar: 'avtr_fallback',
            location: 'wrld_test~123'
        },
        $avatarInfo: { ownerId: 'usr_owner' },
        isFriend: true,
        isBlock: false,
        isMute: false,
        isInteractOff: false,
        isMuteChat: false,
        isShowAvatar: false,
        isHideAvatar: false,
        outgoingRequest: false,
        incomingRequest: false
    });
}

function createMockDeps(overrides = {}) {
    return {
        t: vi.fn((key) => key),
        toast: Object.assign(vi.fn(), {
            success: vi.fn(),
            error: vi.fn()
        }),
        modalStore: {
            confirm: vi.fn(() => Promise.resolve({ ok: true }))
        },
        currentUser: ref({ id: 'usr_current', isBoopingEnabled: true }),
        cachedUsers: new Map([['usr_test123', { id: 'usr_test123', displayName: 'TestUser' }]]),
        friendLogTable: ref({ data: [] }),
        lastLocation: ref({ location: 'wrld_test~123' }),
        lastLocationDestination: ref('wrld_dest~456'),
        inviteGroupDialog: ref({ groupId: '', userId: '', visible: false }),
        showUserDialog: vi.fn(),
        showFavoriteDialog: vi.fn(),
        showAvatarDialog: vi.fn(),
        showAvatarAuthorDialog: vi.fn(),
        showModerateGroupDialog: vi.fn(),
        showSendBoopDialog: vi.fn(),
        showModerationReportDialog: vi.fn(),
        showGalleryPage: vi.fn(),
        getFriendRequest: vi.fn(() => ''),
        getIgnoredFriendRequest: vi.fn(() => undefined),
        handleFriendDelete: vi.fn(),
        applyPlayerModeration: vi.fn((json) => json),
        handlePlayerModerationDelete: vi.fn(),
        refreshInviteMessageTableData: vi.fn(),
        clearInviteImageUpload: vi.fn(),
        instanceStore: {
            showPreviousInstancesListDialog: vi.fn()
        },
        useNotificationStore: vi.fn(() => ({
            handleNotificationAccept: vi.fn(),
            handleNotificationHide: vi.fn()
        })),
        ...overrides
    };
}

describe('useUserDialogCommands', () => {
    let userDialog;
    let deps;

    beforeEach(() => {
        vi.clearAllMocks();
        userDialog = createMockUserDialog();
        deps = createMockDeps();
    });

    describe('handleSendFriendRequest (internal)', () => {
        it('Accept Friend Request without a local notification should not add a FriendRequest log', async () => {
            friendRequest.sendFriendRequest.mockResolvedValue({
                params: { userId: 'usr_test123' },
                json: { success: true }
            });
            userDialog.value.isFriend = false;
            const { userDialogCommand } = useUserDialogCommands(userDialog, deps);
            userDialogCommand('Accept Friend Request');
            await vi.waitFor(() => {
                expect(userDialog.value.isFriend).toBe(true);
            });
            expect(friendRequest.sendFriendRequest).toHaveBeenCalledWith({ userId: 'usr_test123' });
            expect(database.addFriendLogHistory).not.toHaveBeenCalled();
        });

        it('Accept Friend Request with an ignored request accepts its notification', async () => {
            const handleNotificationAccept = vi.fn();
            deps.getIgnoredFriendRequest = vi.fn(() => ({ id: 'frq_ignored' }));
            deps.useNotificationStore = vi.fn(() => ({ handleNotificationAccept, handleNotificationHide: vi.fn() }));
            notificationRequest.acceptFriendRequestNotification.mockResolvedValue({
                params: { notificationId: 'frq_ignored' }
            });
            userDialog.value.isFriend = false;
            userDialog.value.incomingRequest = true;
            const { userDialogCommand } = useUserDialogCommands(userDialog, deps);
            userDialogCommand('Accept Friend Request');
            await vi.waitFor(() => {
                expect(userDialog.value.isFriend).toBe(true);
            });
            expect(notificationRequest.acceptFriendRequestNotification).toHaveBeenCalledWith({
                notificationId: 'frq_ignored'
            });
            expect(handleNotificationAccept).toHaveBeenCalled();
            expect(userDialog.value.incomingRequest).toBe(false);
            expect(friendRequest.sendFriendRequest).not.toHaveBeenCalled();
            expect(database.addFriendLogHistory).not.toHaveBeenCalled();
        });

        it('Accept Friend Request falls back to sending when accepting the ignored request fails', async () => {
            deps.getIgnoredFriendRequest = vi.fn(() => ({ id: 'frq_ignored' }));
            notificationRequest.acceptFriendRequestNotification.mockRejectedValue(new Error('404'));
            friendRequest.sendFriendRequest.mockResolvedValue({
                params: { userId: 'usr_test123' },
                json: { success: true }
            });
            vi.spyOn(console, 'error').mockImplementation(() => {});
            userDialog.value.isFriend = false;
            const { userDialogCommand } = useUserDialogCommands(userDialog, deps);
            userDialogCommand('Accept Friend Request');
            await vi.waitFor(() => {
                expect(userDialog.value.isFriend).toBe(true);
            });
            expect(friendRequest.sendFriendRequest).toHaveBeenCalledWith({ userId: 'usr_test123' });
            expect(database.addFriendLogHistory).not.toHaveBeenCalled();
        });

        it('Decline Friend Request clears the incoming dot right away and hides the ignored notification', async () => {
            const handleNotificationHide = vi.fn();
            deps.getIgnoredFriendRequest = vi.fn(() => ({ id: 'frq_ignored' }));
            deps.useNotificationStore = vi.fn(() => ({ handleNotificationAccept: vi.fn(), handleNotificationHide }));
            let release;
            friendRequest.cancelFriendRequest.mockReturnValue(
                new Promise((resolve) => {
                    release = () => resolve({ params: { userId: 'usr_test123' }, json: {} });
                })
            );
            userDialog.value.incomingRequest = true;
            const { userDialogCommand } = useUserDialogCommands(userDialog, deps);
            userDialogCommand('Decline Friend Request');
            await vi.waitFor(() => {
                expect(friendRequest.cancelFriendRequest).toHaveBeenCalled();
            });
            expect(userDialog.value.incomingRequest).toBe(false); // before the request resolves
            release();
            await vi.waitFor(() => {
                expect(handleNotificationHide).toHaveBeenCalledWith('frq_ignored');
            });
            expect(userDialog.value.incomingRequest).toBe(false);
            expect(database.addFriendLogHistory).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'PendingFriendRequestDeclined', userId: 'usr_test123' })
            );
        });

        it('Decline Friend Request restores the incoming dot when the request fails', async () => {
            friendRequest.cancelFriendRequest.mockRejectedValue(new Error('boom'));
            vi.spyOn(console, 'error').mockImplementation(() => {});
            userDialog.value.incomingRequest = true;
            const { userDialogCommand } = useUserDialogCommands(userDialog, deps);
            userDialogCommand('Decline Friend Request');
            await vi.waitFor(() => {
                expect(friendRequest.cancelFriendRequest).toHaveBeenCalled();
            });
            await vi.waitFor(() => {
                expect(userDialog.value.incomingRequest).toBe(true);
            });
            expect(database.addFriendLogHistory).not.toHaveBeenCalled();
        });
    });
});
