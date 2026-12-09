import { describe, expect, it, vi } from 'vitest';

// Each shim is replaced by a sentinel: these tests check which global gets
// which shim, not what the shims do (their own tests cover that).
const mocks = vi.hoisted(() => ({
    installUnhandledRejectionReporting: vi.fn(),
    installPipelineRelay: vi.fn()
}));
const sentinel = (name) => ({ sentinel: name });

vi.mock('../../vrcx/src/shared/utils/unhandledRejectionReporting.js', () => ({
    installUnhandledRejectionReporting: mocks.installUnhandledRejectionReporting
}));
vi.mock('../../client-web/shims/app-api.js', () => ({ appApiTarget: sentinel('web AppApi') }));
vi.mock('../../client-web/shims/asset-bundle-manager.js', () => ({
    assetBundleManagerTarget: sentinel('web AssetBundleManager')
}));
vi.mock('../../client-web/shims/entity-cache-target.js', () => ({ entityCacheTarget: sentinel('web EntityCache') }));
vi.mock('../../client-web/shims/log-watcher.js', () => ({ logWatcherTarget: sentinel('web LogWatcher') }));
vi.mock('../../client-web/shims/user-cache-target.js', () => ({ userCacheTarget: sentinel('web UserCache') }));
vi.mock('../../client-web/shims/vrcx-storage.js', () => ({ vrcxStorageTarget: sentinel('web VRCXStorage') }));
vi.mock('../../client-web/shims/webapi-target.js', () => ({ webApiTarget: sentinel('web WebApi') }));
vi.mock('../../client-desktop/shims/entity-cache-target.js', () => ({
    entityCacheTarget: sentinel('desktop EntityCache')
}));
vi.mock('../../client-desktop/shims/pipeline-relay.js', () => ({ installPipelineRelay: mocks.installPipelineRelay }));
vi.mock('../../client-desktop/shims/update-service.js', () => ({ updateService: sentinel('desktop updateService') }));
vi.mock('../../client-desktop/shims/user-cache-target.js', () => ({ userCacheTarget: sentinel('desktop UserCache') }));
vi.mock('../../client-desktop/shims/webapi-target.js', () => ({ webApiTarget: sentinel('desktop WebApi') }));

const { installWebGlobals } = await import('../../client-web/shims/install-globals.js');
const { installDesktopGlobals } = await import('../../client-desktop/shims/install-globals.js');

describe('installWebGlobals', () => {
    it('installs every web shim as its global, and the rejection toast', () => {
        installWebGlobals();
        expect(window.AppApi).toEqual(sentinel('web AppApi'));
        expect(window.WebApi).toEqual(sentinel('web WebApi'));
        expect(window.VRCXStorage).toEqual(sentinel('web VRCXStorage'));
        expect(window.LogWatcher).toEqual(sentinel('web LogWatcher'));
        expect(window.AssetBundleManager).toEqual(sentinel('web AssetBundleManager'));
        expect(window.UserCache).toEqual(sentinel('web UserCache'));
        expect(window.EntityCache).toEqual(sentinel('web EntityCache'));
        expect(mocks.installUnhandledRejectionReporting).toHaveBeenCalled();
    });
});

describe('installDesktopGlobals', () => {
    it("replaces upstream's WebApi and SQLite, and keeps its native objects", () => {
        // What upstream's Electron branch of interopApi.js has installed by then.
        const nativeAppApi = { native: 'AppApiElectron' };
        window.AppApi = nativeAppApi;
        window.WebApi = { native: 'WebApi' };
        window.SQLite = { native: 'SQLite' };
        mocks.installUnhandledRejectionReporting.mockClear();

        installDesktopGlobals();

        expect(window.WebApi).toEqual(sentinel('desktop WebApi'));
        expect(window.SQLite).toBeUndefined();
        expect(window.AppApi).toBe(nativeAppApi);
        expect(window.UserCache).toEqual(sentinel('desktop UserCache'));
        expect(window.EntityCache).toEqual(sentinel('desktop EntityCache'));
        expect(window.updateService).toEqual(sentinel('desktop updateService'));
        expect(mocks.installPipelineRelay).toHaveBeenCalled();
        expect(mocks.installUnhandledRejectionReporting).toHaveBeenCalled();
    });

    it('leaves the native SQLite and WebApi alone in local mode, and checks for updates through the main process', async () => {
        const nativeWebApi = { native: 'WebApi' };
        const nativeSqlite = { native: 'SQLite' };
        window.WebApi = nativeWebApi;
        window.SQLite = nativeSqlite;
        delete window.UserCache;
        mocks.installPipelineRelay.mockClear();
        const getLocalUpdateInfo = vi.fn(async () => ({ serverVersion: 'local', release: null }));
        window.vrcxDesktopAgent = { mode: 'local', getLocalUpdateInfo };
        try {
            installDesktopGlobals();
            expect(await window.updateService.getUpdateInfo()).toEqual({ serverVersion: 'local', release: null });
            expect(getLocalUpdateInfo).toHaveBeenCalledOnce();
        } finally {
            delete window.vrcxDesktopAgent;
        }

        expect(window.WebApi).toBe(nativeWebApi);
        expect(window.SQLite).toBe(nativeSqlite);
        expect(window.UserCache).toBeUndefined();
        expect(mocks.installPipelineRelay).not.toHaveBeenCalled();
    });
});
