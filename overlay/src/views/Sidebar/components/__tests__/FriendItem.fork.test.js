import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const mocks = vi.hoisted(() => ({
    appearanceStore: {
        hideNicknames: false,
        isShowStatusInsteadOfPrivate: { value: false }
    },
    friendStore: {
        isRefreshFriendsLoading: false,
        allFavoriteFriendIds: new Set()
    },
    userStore: {},
    showUserDialog: vi.fn(),
    confirmDeleteFriend: vi.fn(),
    isActionRecent: vi.fn(() => false)
}));

vi.mock('pinia', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        storeToRefs: (store) => store
    };
});

vi.mock('../../../../stores', () => ({
    useAppearanceSettingsStore: () => mocks.appearanceStore,
    useFriendStore: () => mocks.friendStore,
    useUserStore: () => mocks.userStore
}));

vi.mock('../../../../coordinators/userCoordinator', () => ({
    showUserDialog: (...args) => mocks.showUserDialog(...args)
}));

vi.mock('../../../../coordinators/friendRelationshipCoordinator', () => ({
    confirmDeleteFriend: (...args) => mocks.confirmDeleteFriend(...args)
}));

vi.mock('../../../../composables/useRecentActions', async (importOriginal) => ({
    ...(await importOriginal()),
    isAnyActionRecent: (userId, actionTypes) =>
        actionTypes.some((actionType) => mocks.isActionRecent(userId, actionType))
}));

vi.mock('../../../../shared/utils', async (importOriginal) => ({
    ...(await importOriginal()),
    userImage: vi.fn(() => 'https://example.com/avatar.png'),
    userStatusClass: vi.fn(() => 'status-online')
}));

vi.mock('vue-i18n', () => ({
    useI18n: () => ({
        t: (key) => key,
        locale: require('vue').ref('en')
    })
}));

vi.mock('@/components/ui/avatar', () => ({
    Avatar: {
        template: '<div data-testid="avatar"><slot /></div>'
    },
    AvatarImage: {
        props: ['src'],
        template: '<img data-testid="avatar-image" :src="src" />'
    },
    AvatarFallback: {
        template: '<span data-testid="avatar-fallback"><slot /></span>'
    }
}));

vi.mock('@/components/ui/button', () => ({
    Button: {
        emits: ['click'],
        template: '<button data-testid="delete-button" @click="$emit(\'click\', $event)"><slot /></button>'
    }
}));

vi.mock('@/components/ui/spinner', () => ({
    Spinner: {
        template: '<span data-testid="spinner" />'
    }
}));

vi.mock('@/components/Location.vue', () => ({
    default: {
        props: ['location', 'traveling', 'link'],
        template: '<span data-testid="location">{{ location }}|{{ traveling }}</span>'
    }
}));

vi.mock('@/components/Timer.vue', () => ({
    default: {
        props: ['epoch'],
        template: '<span data-testid="timer">{{ epoch }}</span>'
    }
}));

vi.mock('@/components/IconFrame.vue', () => ({
    default: { template: '<span data-testid="icon-frame" />' }
}));

vi.mock('lucide-vue-next', () => ({
    Clock: {
        template: '<span data-testid="icon-clock" />'
    },
    User: {
        template: '<span data-testid="icon-user" />'
    },
    Trash2: {
        template: '<span data-testid="icon-trash" />'
    }
}));

import FriendItem from '../FriendItem.vue';

function makeFriend(overrides = {}) {
    return {
        id: 'usr_1',
        name: 'Alice',
        state: 'active',
        pendingOffline: false,
        $nickName: 'Ali',
        ref: {
            displayName: 'Alice',
            $userColour: '#fff',
            statusDescription: 'Online',
            location: 'wrld_abc:123',
            travelingToLocation: '',
            $location_at: 123
        },
        ...overrides
    };
}

function mountItem(props = {}) {
    return mount(FriendItem, {
        props: {
            friend: makeFriend(),
            isGroupByInstance: false,
            ...props
        }
    });
}

describe('FriendItem.vue', () => {
    beforeEach(() => {
        mocks.appearanceStore.hideNicknames = false;
        mocks.appearanceStore.isShowStatusInsteadOfPrivate.value = false;
        mocks.friendStore.isRefreshFriendsLoading = false;
        mocks.friendStore.allFavoriteFriendIds = new Set();
        mocks.confirmDeleteFriend.mockReset();
        mocks.showUserDialog.mockReset();
        mocks.isActionRecent.mockReset();
        mocks.isActionRecent.mockReturnValue(false);
    });

    describe('pending offline', () => {
        test('shows an elapsed offline timer while pending', () => {
            const wrapper = mountItem({
                friend: makeFriend({
                    state: 'online',
                    pendingOffline: true,
                    pendingOfflineSince: Date.now() - 5000
                })
            });

            expect(wrapper.text()).toContain('side_panel.offline_for');
            expect(wrapper.text()).toMatch(/0:0[4-6]/);
            expect(wrapper.find('[data-testid="location"]').exists()).toBe(false);
        });

        test('does not show the timer when not pending', () => {
            const wrapper = mountItem({ friend: makeFriend({ state: 'online' }) });

            expect(wrapper.text()).not.toContain('side_panel.offline_for');
        });
    });

    describe('showStatusInsteadOfPrivate', () => {
        const privateFriend = (statusDescription) =>
            makeFriend({
                state: 'online',
                ref: { ...makeFriend().ref, location: 'private', statusDescription }
            });

        test('shows the status description instead of the location when enabled', () => {
            mocks.appearanceStore.isShowStatusInsteadOfPrivate.value = true;
            const wrapper = mountItem({ friend: privateFriend('Busy coding') });

            expect(wrapper.text()).toContain('Busy coding');
            expect(wrapper.find('[data-testid="location"]').exists()).toBe(false);
        });

        test('falls back to the location when the status description is empty', () => {
            mocks.appearanceStore.isShowStatusInsteadOfPrivate.value = true;
            const wrapper = mountItem({ friend: privateFriend('') });

            expect(wrapper.find('[data-testid="location"]').exists()).toBe(true);
        });

        test('keeps the location when disabled', () => {
            const wrapper = mountItem({ friend: privateFriend('Busy coding') });

            expect(wrapper.find('[data-testid="location"]').exists()).toBe(true);
            expect(wrapper.text()).not.toContain('Busy coding');
        });
    });
});
