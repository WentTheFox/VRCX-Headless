import { beforeEach, describe, expect, test, vi } from 'vitest';

// Fork: opening a group/world/avatar dialog must not keep showing the
// previously opened entity while the new one loads (or after it fails).

const { pending } = vi.hoisted(() => ({ pending: () => new Promise(() => {}) }));

const mocks = vi.hoisted(() => ({
    groupStore: { groupDialog: {} },
    worldStore: { worldDialog: {}, cachedWorlds: new Map() },
    avatarStore: { avatarDialog: {}, cachedAvatars: new Map(), cachedAvatarModerations: new Map() },
    uiStore: { openDialog: vi.fn(() => true), setDialogCrumbLabel: vi.fn(), jumpBackDialogCrumb: vi.fn() },
    instanceStore: { applyGroupDialogInstances: vi.fn(), applyWorldDialogInstances: vi.fn() },
    favoriteStore: { getCachedFavoritesByObjectId: vi.fn(() => false), localAvatarFavoritesList: [] },
    locationStore: { lastLocation: { location: '' } },
    userStore: { isLocalUserVrcPlusSupporter: false, userDialog: {} },
    getGroup: vi.fn(),
    getWorld: vi.fn(),
    fetch: vi.fn()
}));

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../plugins/i18n', () => ({ i18n: { global: { t: (key) => key } } }));
vi.mock('../../stores/group', () => ({ useGroupStore: () => mocks.groupStore }));
vi.mock('../../stores/world', () => ({ useWorldStore: () => mocks.worldStore }));
vi.mock('../../stores/avatar', () => ({ useAvatarStore: () => mocks.avatarStore }));
vi.mock('../../stores/ui', () => ({ useUiStore: () => mocks.uiStore }));
vi.mock('../../stores/instance', () => ({ useInstanceStore: () => mocks.instanceStore }));
vi.mock('../../stores/favorite', () => ({ useFavoriteStore: () => mocks.favoriteStore }));
vi.mock('../../stores/location', () => ({ useLocationStore: () => mocks.locationStore }));
vi.mock('../../stores/user', () => ({ useUserStore: () => mocks.userStore }));
vi.mock('../../api', () => ({
    queryRequest: { fetch: (...args) => mocks.fetch(...args) },
    groupRequest: { getGroup: (...args) => mocks.getGroup(...args) },
    worldRequest: { getWorld: (...args) => mocks.getWorld(...args) },
    avatarRequest: { getAvatar: (...args) => mocks.fetch(...args) },
    miscRequest: {}
}));
vi.mock('../../services/database', () => ({
    database: {
        getLastVisit: vi.fn(pending),
        getVisitCount: vi.fn(pending),
        getTimeSpentInWorld: vi.fn(pending)
    }
}));
vi.mock('../../services/config', () => ({ default: {} }));
vi.mock('../../services/webapi', () => ({ default: {} }));
vi.mock('../memoCoordinator', () => ({ getWorldMemo: vi.fn(pending) }));
vi.mock('../userCoordinator', () => ({ refreshUserDialogAvatars: vi.fn(), showUserDialog: vi.fn() }));

import { showAvatarDialog } from '../avatarCoordinator';
import { showGroupDialog } from '../groupCoordinator';
import { showWorldDialog } from '../worldCoordinator';

const oldRef = { id: 'old', name: 'Previously opened' };

describe('entity dialogs clear the previous entity on open', () => {
    beforeEach(() => {
        mocks.groupStore.groupDialog = { id: 'grp_old', ref: oldRef };
        mocks.worldStore.worldDialog = { id: 'wrld_old', ref: oldRef };
        mocks.avatarStore.avatarDialog = { id: 'avtr_old', ref: oldRef };
        mocks.avatarStore.cachedAvatars.clear();
    });

    test('group dialog', () => {
        mocks.getGroup.mockReturnValue(pending());
        showGroupDialog('grp_new');
        expect(mocks.groupStore.groupDialog).toMatchObject({ id: 'grp_new', loading: true });
        expect(mocks.groupStore.groupDialog.ref).toEqual({});
    });

    test('world dialog', () => {
        mocks.getWorld.mockReturnValue(pending());
        showWorldDialog('wrld_new');
        expect(mocks.worldStore.worldDialog).toMatchObject({ id: 'wrld_new', loading: true });
        expect(mocks.worldStore.worldDialog.ref).toEqual({});
    });

    test('avatar dialog without a cached avatar', () => {
        mocks.fetch.mockReturnValue(pending());
        showAvatarDialog('avtr_new');
        expect(mocks.avatarStore.avatarDialog).toMatchObject({ id: 'avtr_new', loading: true });
        expect(mocks.avatarStore.avatarDialog.ref).toEqual({});
    });

    test('a refresh keeps the entity already shown', () => {
        const group = { id: 'grp_old', name: 'Shown' };
        const world = { id: 'wrld_old', name: 'Shown' };
        const avatar = { id: 'avtr_old', name: 'Shown' };
        mocks.groupStore.groupDialog = { id: 'grp_old', ref: group };
        mocks.worldStore.worldDialog = { id: 'wrld_old', ref: world };
        mocks.avatarStore.avatarDialog = { id: 'avtr_old', ref: avatar };
        mocks.getGroup.mockReturnValue(pending());
        mocks.getWorld.mockReturnValue(pending());
        mocks.fetch.mockReturnValue(pending());

        showGroupDialog('grp_old', { forceRefresh: true });
        showWorldDialog('wrld_old', null, { forceRefresh: true });
        showAvatarDialog('avtr_old', { forceRefresh: true });

        expect(mocks.groupStore.groupDialog.ref).toBe(group);
        expect(mocks.worldStore.worldDialog.ref).toBe(world);
        expect(mocks.avatarStore.avatarDialog.ref).toBe(avatar);
    });

    test('avatar dialog shows a cached avatar straight away', () => {
        const cached = { id: 'avtr_new', name: 'Cached' };
        mocks.avatarStore.cachedAvatars.set('avtr_new', cached);
        mocks.fetch.mockReturnValue(pending());
        showAvatarDialog('avtr_new');
        expect(mocks.avatarStore.avatarDialog.ref).toBe(cached);
    });
});
