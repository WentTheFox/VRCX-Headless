import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
    configRepository: {
        getString: vi.fn(),
        setString: vi.fn()
    },
    changeLogRemoveLinks: vi.fn((value) => value),
    toast: {
        error: vi.fn(),
        success: vi.fn(),
        warning: vi.fn()
    }
}));

vi.mock('../../services/config', () => ({
    default: mocks.configRepository
}));

vi.mock('../../shared/utils', () => ({
    changeLogRemoveLinks: (...args) => mocks.changeLogRemoveLinks(...args)
}));

vi.mock('vue-sonner', () => ({
    toast: mocks.toast
}));

vi.mock('vue-i18n', () => ({
    useI18n: () => ({
        t: (key) => key,
        locale: require('vue').ref('en')
    })
}));

function flushPromises() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

import { useVRCXUpdaterStore } from '../vrcxUpdater';

describe('useVRCXUpdaterStore.checkForForkUpdate', () => {
    beforeEach(async () => {
        mocks.configRepository.getString.mockImplementation((_key, defaultValue) =>
            Promise.resolve(defaultValue ?? '')
        );
        mocks.configRepository.setString.mockResolvedValue(undefined);

        globalThis.LINUX = true;
        globalThis.AppApi = {
            GetVersion: vi.fn().mockResolvedValue('VRCX Headless 20260718.11.0'),
            DownloadUpdate: vi.fn().mockResolvedValue(undefined),
            CheckUpdateProgress: vi.fn().mockResolvedValue(0)
        };
        window.electron = {
            getArch: vi.fn().mockResolvedValue('x64'),
            getNoUpdater: vi.fn().mockResolvedValue(false),
            restartApp: vi.fn()
        };
        globalThis.updateService = {
            getUpdateInfo: vi.fn()
        };

        setActivePinia(createPinia());
        useVRCXUpdaterStore();
        await flushPromises();
        vi.clearAllMocks();
    });

    afterAll(() => {
        globalThis.LINUX = false;
        delete globalThis.updateService;
        delete window.electron;
    });

    test('reports in-sync when the offered release matches the installed version', async () => {
        // The offered release, not the server's own reported version, is
        // what determines in-sync now — a client-only PATCH release never
        // needs the server redeployed, so the two can legitimately differ
        // (see the "offers a newer PATCH" test below).
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.11.0',
            release: { tag: 'v20260718.11.0', assets: [] }
        });

        await store.checkForForkUpdate();

        expect(store.forkUpdateStatus).toBe('in-sync');
        expect(globalThis.AppApi.DownloadUpdate).not.toHaveBeenCalled();
    });

    test('downloads, verifies, and restarts automatically when a matching release exists', async () => {
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.12.0',
            release: {
                tag: 'v20260718.12.0',
                assets: [
                    {
                        name: 'VRCX.Headless.Setup.20260718.12.0.win-x64.exe',
                        digest: `sha256:${'1'.repeat(64)}`,
                        size: 42,
                        downloadUrl: 'https://example.invalid/win-x64.exe'
                    },
                    {
                        name: 'VRCX.Headless.Setup.20260718.12.0.win-arm64.exe',
                        digest: `sha256:${'2'.repeat(64)}`,
                        size: 99,
                        downloadUrl: 'https://example.invalid/win-arm64.exe'
                    }
                ]
            }
        });

        await store.checkForForkUpdate();

        expect(globalThis.AppApi.DownloadUpdate).toHaveBeenCalledWith(
            'https://example.invalid/win-x64.exe',
            '1'.repeat(64),
            42
        );
        expect(window.electron.restartApp).toHaveBeenCalled();
    });

    test('installs a newer PATCH release even though the server itself still reports an older PATCH', async () => {
        // update-release.js offers the highest PATCH published under the
        // server's own MINOR, not an exact match of what the server
        // currently reports — a PATCH-only release is client-only by
        // definition and never requires the server to be redeployed.
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.11.0',
            release: {
                tag: 'v20260718.11.2',
                assets: [
                    {
                        name: 'VRCX.Headless.Setup.20260718.11.2.win-x64.exe',
                        digest: `sha256:${'3'.repeat(64)}`,
                        size: 42,
                        downloadUrl: 'https://example.invalid/win-x64.exe'
                    }
                ]
            }
        });

        await store.checkForForkUpdate();

        expect(globalThis.AppApi.DownloadUpdate).toHaveBeenCalledWith(
            'https://example.invalid/win-x64.exe',
            '3'.repeat(64),
            42
        );
        expect(window.electron.restartApp).toHaveBeenCalled();
    });

    test('refuses to downgrade when the offered release is older than what is installed', async () => {
        // Guards against update-release.js's own 30-minute cache offering a
        // stale answer right after a newer release was just published —
        // found live causing a real downgrade-then-reinstall loop.
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.10.0',
            release: {
                tag: 'v20260718.10.0',
                assets: [
                    {
                        name: 'VRCX.Headless.Setup.20260718.10.0.win-x64.exe',
                        digest: `sha256:${'4'.repeat(64)}`,
                        size: 42,
                        downloadUrl: 'https://example.invalid/win-x64.exe'
                    }
                ]
            }
        });

        await store.checkForForkUpdate();

        expect(globalThis.AppApi.DownloadUpdate).not.toHaveBeenCalled();
        expect(window.electron.restartApp).not.toHaveBeenCalled();
        expect(store.forkUpdateStatus).toBe('in-sync');
    });

    test('warns without installing when the mismatched server version has no published release yet', async () => {
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.12.0',
            release: null
        });

        await store.checkForForkUpdate();

        expect(store.forkUpdateStatus).toBe('mismatch-offline');
        expect(globalThis.AppApi.DownloadUpdate).not.toHaveBeenCalled();
        expect(mocks.toast.error).toHaveBeenCalled();
    });

    test('refuses to install when a matching asset has no verifiable sha256 digest', async () => {
        // Guards against GitHub ever changing its digest algorithm (or
        // dropping it) — should surface as a loud failure, never a silent
        // "nothing to install" that looks identical to being up to date.
        const store = useVRCXUpdaterStore();
        globalThis.updateService.getUpdateInfo.mockResolvedValue({
            serverVersion: '20260718.12.0',
            release: {
                tag: 'v20260718.12.0',
                assets: [
                    {
                        name: 'VRCX.Headless.Setup.20260718.12.0.win-x64.exe',
                        digest: 'sha512:not-actually-sha256',
                        size: 42,
                        downloadUrl: 'https://example.invalid/win-x64.exe'
                    }
                ]
            }
        });

        await store.checkForForkUpdate();

        expect(globalThis.AppApi.DownloadUpdate).not.toHaveBeenCalled();
        expect(window.electron.restartApp).not.toHaveBeenCalled();
        expect(store.forkUpdateStatus).toBe('mismatch-offline');
        expect(store.forkUpdateError).toContain('no verifiable sha256 digest');
        expect(mocks.toast.error).toHaveBeenCalled();
    });

    test('reports unsupported and never checks or installs when this run cannot self-update', async () => {
        // A dev/unpacked run (no AppImage on Linux): Dotnet/Update.cs has
        // nothing to swap, so the store must not even start a download.
        window.electron.getCanSelfUpdate = vi.fn().mockResolvedValue(false);
        setActivePinia(createPinia());
        const store = useVRCXUpdaterStore();
        await flushPromises();
        // Loading asks the server once which repository is in effect.
        const callsAtLoad = globalThis.updateService.getUpdateInfo.mock.calls.length;

        expect(store.canSelfUpdate).toBe(false);
        expect(store.forkUpdateStatus).toBe('unsupported');

        await store.checkForForkUpdate({ force: true });

        expect(store.forkUpdateStatus).toBe('unsupported');
        expect(globalThis.updateService.getUpdateInfo).toHaveBeenCalledTimes(callsAtLoad);
        expect(globalThis.AppApi.DownloadUpdate).not.toHaveBeenCalled();
        delete window.electron.getCanSelfUpdate;
    });

    test('does nothing outside the Electron build', async () => {
        globalThis.LINUX = false;
        const store = useVRCXUpdaterStore();

        await store.checkForForkUpdate();

        expect(globalThis.updateService.getUpdateInfo).not.toHaveBeenCalled();
        globalThis.LINUX = true;
    });
});

// Fork (VRCX-Headless): ChangelogDialog.vue owns the start-up announcement.
describe('useVRCXUpdaterStore start-up announcement', () => {
    test('a changed version is only recorded, never announced by the store', async () => {
        mocks.configRepository.getString.mockImplementation((key, defaultValue) =>
            Promise.resolve(key === 'VRCX_lastVRCXVersion' ? 'VRCX 2026.09.16' : (defaultValue ?? ''))
        );
        mocks.configRepository.setString.mockResolvedValue(undefined);
        globalThis.LINUX = false;
        globalThis.AppApi = { GetVersion: vi.fn().mockResolvedValue('VRCX Headless 2026.11.14') };

        setActivePinia(createPinia());
        const store = useVRCXUpdaterStore();
        await flushPromises();

        expect(store.changeLogDialog.visible).toBe(false);
        expect(store.whatsNewDialog.visible).toBeFalsy();
        expect(mocks.configRepository.setString).toHaveBeenCalledWith('VRCX_lastVRCXVersion', 'VRCX 2026.11.14');
    });
});

describe('useVRCXUpdaterStore.setForkUpdateRepo', () => {
    test('a write the server refuses shows an error and restores the previous repository', async () => {
        mocks.configRepository.getString.mockImplementation((_key, defaultValue) =>
            Promise.resolve(defaultValue ?? '')
        );
        mocks.configRepository.setString.mockResolvedValue(undefined);
        globalThis.LINUX = false;
        globalThis.AppApi = { GetVersion: vi.fn().mockResolvedValue('VRCX Headless 2026.11.14') };

        setActivePinia(createPinia());
        const store = useVRCXUpdaterStore();
        await flushPromises();
        vi.clearAllMocks();
        const before = store.forkUpdateRepoUrl;
        mocks.configRepository.setString.mockRejectedValue(new Error('Config key is read-only: VRCX_forkUpdateRepo'));

        const saved = await store.setForkUpdateRepo('https://github.com/someone/elsewhere');

        expect(saved).toBe(false);
        expect(store.forkUpdateRepoUrl).toBe(before);
        expect(mocks.toast.error).toHaveBeenCalledWith('message.vrcx_updater.fork_repo_refused');
    });
});

describe('useVRCXUpdaterStore Check Now and the update repository', () => {
    const defaultRepo = 'WentTheFox/VRCX-Headless';
    const refusal = new Error('Config key is read-only: VRCX_forkUpdateRepo');

    function inSyncInfo(repoLocked) {
        return {
            serverVersion: '20260718.11.0',
            release: { tag: 'v20260718.11.0', assets: [] },
            repo: defaultRepo,
            repoLocked
        };
    }

    async function loadStore() {
        setActivePinia(createPinia());
        const store = useVRCXUpdaterStore();
        await flushPromises();
        return store;
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.configRepository.getString.mockImplementation((_key, defaultValue) =>
            Promise.resolve(defaultValue ?? '')
        );
        mocks.configRepository.setString.mockImplementation((key) =>
            key === 'VRCX_forkUpdateRepo' ? Promise.reject(refusal) : Promise.resolve(undefined)
        );
        globalThis.LINUX = true;
        globalThis.AppApi = {
            GetVersion: vi.fn().mockResolvedValue('VRCX Headless 20260718.11.0'),
            DownloadUpdate: vi.fn().mockResolvedValue(undefined),
            CheckUpdateProgress: vi.fn().mockResolvedValue(0)
        };
        window.electron = {
            getArch: vi.fn().mockResolvedValue('x64'),
            getNoUpdater: vi.fn().mockResolvedValue(false),
            restartApp: vi.fn()
        };
        globalThis.updateService = { getUpdateInfo: vi.fn().mockResolvedValue(inSyncInfo(true)) };
    });

    afterAll(() => {
        globalThis.LINUX = false;
        delete globalThis.updateService;
        delete window.electron;
    });

    test('with the field unchanged, runs the check against a server that refuses the write, with no error toast', async () => {
        const store = await loadStore();

        await store.checkForForkUpdate({ force: true, repoInput: store.forkUpdateRepoUrl });

        expect(mocks.configRepository.setString).not.toHaveBeenCalledWith('VRCX_forkUpdateRepo', expect.anything());
        expect(globalThis.updateService.getUpdateInfo).toHaveBeenCalledWith({ force: true });
        expect(store.forkUpdateStatus).toBe('in-sync');
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    test('asks the server first when loading could not learn whether the repository is locked', async () => {
        globalThis.updateService.getUpdateInfo.mockRejectedValueOnce(new Error('offline'));
        const store = await loadStore();

        await store.checkForForkUpdate({ force: true, repoInput: 'https://github.com/someone/elsewhere' });

        expect(store.forkUpdateRepoLocked).toBe(true);
        expect(mocks.configRepository.setString).not.toHaveBeenCalledWith('VRCX_forkUpdateRepo', expect.anything());
        expect(store.forkUpdateStatus).toBe('in-sync');
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    test('shows the locked server repository, not a stored value the server ignores', async () => {
        mocks.configRepository.getString.mockImplementation((key, defaultValue) =>
            Promise.resolve(key === 'VRCX_forkUpdateRepo' ? 'someone/elsewhere' : (defaultValue ?? ''))
        );

        const store = await loadStore();

        expect(store.forkUpdateRepoLocked).toBe(true);
        expect(store.forkUpdateRepoUrl).toBe(`https://github.com/${defaultRepo}`);
    });

    test('in local mode, shows the build repository locked from the start and never saves a typed one', async () => {
        // Local mode's check always uses this build's repository, so an
        // editable field would save a value the check then ignores. Passing
        // proves the field is locked before any check runs, without asking
        // GitHub at load, and a typed repository is not written.
        window.vrcxDesktopAgent = { mode: 'local' };
        mocks.configRepository.setString.mockResolvedValue(undefined);
        mocks.configRepository.getString.mockImplementation((key, defaultValue) =>
            Promise.resolve(key === 'VRCX_forkUpdateRepo' ? 'someone/elsewhere' : (defaultValue ?? ''))
        );
        try {
            const store = await loadStore();

            expect(store.forkUpdateRepoLocked).toBe(true);
            expect(store.forkUpdateRepoUrl).toBe(`https://github.com/${defaultRepo}`);
            expect(globalThis.updateService.getUpdateInfo).not.toHaveBeenCalled();

            await store.checkForForkUpdate({ force: true, repoInput: 'https://github.com/someone/elsewhere' });
            expect(mocks.configRepository.setString).not.toHaveBeenCalledWith('VRCX_forkUpdateRepo', expect.anything());
        } finally {
            delete window.vrcxDesktopAgent;
        }
    });

    test('on a server that lets clients choose, writes only a repository that differs from the one in effect', async () => {
        mocks.configRepository.setString.mockResolvedValue(undefined);
        globalThis.updateService.getUpdateInfo.mockResolvedValue(inSyncInfo(false));
        const store = await loadStore();

        await store.checkForForkUpdate({ force: true, repoInput: store.forkUpdateRepoUrl });
        expect(mocks.configRepository.setString).not.toHaveBeenCalledWith('VRCX_forkUpdateRepo', expect.anything());

        await store.checkForForkUpdate({ force: true, repoInput: 'https://github.com/someone/elsewhere' });
        expect(mocks.configRepository.setString).toHaveBeenCalledWith('VRCX_forkUpdateRepo', 'someone/elsewhere');
    });
});
