import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick, reactive, toRefs } from 'vue';

// The update repository field in Settings keeps its own editable copy of the
// repository; these tests drive the real component's copy against a stand-in
// updater store.

const SERVER_REPO = 'https://github.com/owner/served';

const mocks = vi.hoisted(() => ({
    updaterStore: null,
    checkForForkUpdate: vi.fn()
}));

vi.mock('pinia', () => ({
    storeToRefs: (store) => toRefs(store),
    defineStore: (_id, fn) => fn
}));

vi.mock('vue-i18n', () => ({
    useI18n: () => ({ t: (key) => key })
}));

vi.mock('../../../../../stores', () => ({
    useGeneralSettingsStore: () =>
        reactive({
            isStartAtWindowsStartup: false,
            isStartAsMinimizedState: false,
            isCloseToTray: false,
            disableGpuAcceleration: false,
            disableVrOverlayGpuAcceleration: false,
            setIsStartAtWindowsStartup: vi.fn(),
            setIsStartAsMinimizedState: vi.fn(),
            setIsCloseToTray: vi.fn(),
            setDisableGpuAcceleration: vi.fn(),
            setDisableVrOverlayGpuAcceleration: vi.fn(),
            promptProxySettings: vi.fn()
        }),
    useVRCXUpdaterStore: () => mocks.updaterStore
}));

vi.mock('../../../../../shared/utils', () => ({
    openExternalLink: vi.fn()
}));

import SystemTab from '../SystemTab.vue';

function mountTab() {
    return mount(SystemTab, {
        global: {
            stubs: {
                SettingsGroup: { template: '<section><slot /></section>' },
                SettingsItem: { template: '<div><slot /></div>' },
                Switch: true,
                Input: {
                    props: ['modelValue', 'disabled'],
                    emits: ['update:modelValue'],
                    template:
                        '<input data-testid="repo" :value="modelValue" :disabled="disabled" @input="$emit(\'update:modelValue\', $event.target.value)" />'
                },
                Button: { template: '<button @click="$emit(\'click\')"><slot /></button>' }
            }
        }
    });
}

describe('SystemTab update repository field', () => {
    beforeEach(() => {
        globalThis.LINUX = true;
        mocks.checkForForkUpdate.mockReset();
        mocks.updaterStore = reactive({
            appVersion: 'VRCX Headless',
            upstreamVersion: '',
            latestAppVersion: '',
            noUpdater: true,
            forkUpdateStatus: 'idle',
            forkServerVersion: '',
            forkUpdateRepoUrl: SERVER_REPO,
            forkUpdateRepoLocked: false,
            installedForkVersion: '',
            canSelfUpdate: true,
            checkForVRCXUpdate: vi.fn(),
            showChangeLogDialog: vi.fn(),
            checkForForkUpdate: mocks.checkForForkUpdate,
            updateProgressText: () => ''
        });
    });

    afterEach(() => {
        globalThis.LINUX = false;
    });

    test("replaces a typed repository with the server's once the server locks it", async () => {
        const wrapper = mountTab();
        const field = wrapper.get('[data-testid="repo"]');
        await field.setValue('https://github.com/someone/elsewhere');

        // The repository in effect does not change; only the lock arrives.
        mocks.updaterStore.forkUpdateRepoLocked = true;
        await nextTick();

        expect(field.element.value).toBe(SERVER_REPO);
        expect(field.element.disabled).toBe(true);

        const checkNow = wrapper.findAll('button').find((button) => button.text().includes('check_now'));
        await checkNow.trigger('click');
        expect(mocks.checkForForkUpdate).toHaveBeenCalledWith({ force: true, repoInput: SERVER_REPO });
    });

    test('follows the repository in effect when the store learns a new one', async () => {
        const wrapper = mountTab();
        const field = wrapper.get('[data-testid="repo"]');

        mocks.updaterStore.forkUpdateRepoUrl = 'https://github.com/owner/other';
        await nextTick();

        expect(field.element.value).toBe('https://github.com/owner/other');
    });
});
