import { describe, expect, test, vi } from 'vitest';

// Fork: reopening the world dialog for another instance of the same world, from
// within a dialog, must move the instance the list marks.

const mocks = vi.hoisted(() => ({
    worldStore: { worldDialog: {} },
    uiStore: { openDialog: vi.fn(() => true), setDialogCrumbLabel: vi.fn() },
    instanceStore: { applyWorldDialogInstances: vi.fn() }
}));

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../plugins/i18n', () => ({ i18n: { global: { t: (key) => key } } }));
vi.mock('../../stores/world', () => ({ useWorldStore: () => mocks.worldStore }));
vi.mock('../../stores/ui', () => ({ useUiStore: () => mocks.uiStore }));
vi.mock('../../stores/instance', () => ({ useInstanceStore: () => mocks.instanceStore }));
vi.mock('../../stores/favorite', () => ({ useFavoriteStore: () => ({}) }));
vi.mock('../../stores/location', () => ({ useLocationStore: () => ({}) }));
vi.mock('../../stores/user', () => ({ useUserStore: () => ({}) }));
vi.mock('../../api', () => ({ queryRequest: {}, worldRequest: {}, miscRequest: {} }));
vi.mock('../../services/database', () => ({ database: {} }));
vi.mock('../../services/config', () => ({ default: {} }));
vi.mock('../../services/webapi', () => ({ default: {} }));
vi.mock('../memoCoordinator', () => ({ getWorldMemo: vi.fn() }));

import { showWorldDialog } from '../worldCoordinator';

describe('reopening the world dialog for the same world', () => {
    test('selects the instance it was reopened from', () => {
        mocks.worldStore.worldDialog = {
            id: 'wrld_1',
            ref: { id: 'wrld_1' },
            $location: { instanceId: '1', tag: 'wrld_1:1' }
        };

        showWorldDialog('wrld_1:2', 'abcd');

        expect(mocks.worldStore.worldDialog.$location).toMatchObject({
            instanceId: '2',
            tag: 'wrld_1:2',
            shortName: 'abcd'
        });
        expect(mocks.instanceStore.applyWorldDialogInstances).toHaveBeenCalled();
    });
});
