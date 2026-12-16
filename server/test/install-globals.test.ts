import { describe, expect, it, vi } from 'vitest';

// Each shim is replaced by a sentinel: these tests check which global gets
// which shim, not what the shims do (their own tests cover that).
const mocks = vi.hoisted(() => ({
    installUnhandledRejectionReporting: vi.fn(),
    installDesktopLink: vi.fn(),
    startLink: vi.fn(),
    rpcCall: vi.fn(),
    installDeviceReader: vi.fn(() => ({ sentinel: 'device reader' })),
    reconnect: vi.fn()
}));
vi.mock('../../client-desktop/device/reader.ts', () => ({
    installDeviceReader: mocks.installDeviceReader,
    currentDeviceChannel: () => Promise.resolve({ sender: { reconnect: mocks.reconnect } })
}));
vi.mock('../../client-web/shims/rpc-client.ts', () => ({ rpcCall: mocks.rpcCall }));
vi.mock('../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall: mocks.rpcCall }));
const sentinel = (name) => ({ sentinel: name });

vi.mock('../../vrcx/src/shared/utils/unhandledRejectionReporting.js', () => ({
    installUnhandledRejectionReporting: mocks.installUnhandledRejectionReporting
}));
vi.mock('../../client-web/shims/app-api.ts', () => ({ appApiTarget: sentinel('web AppApi') }));
vi.mock('../../client-web/shims/asset-bundle-manager.ts', () => ({
    assetBundleManagerTarget: sentinel('web AssetBundleManager')
}));
vi.mock('../../client-web/shims/entity-cache-target.ts', () => ({ entityCacheTarget: sentinel('web EntityCache') }));
vi.mock('../../client-web/shims/log-watcher.ts', () => ({ logWatcherTarget: sentinel('web LogWatcher') }));
vi.mock('../../client-web/shims/user-cache-target.ts', () => ({ userCacheTarget: sentinel('web UserCache') }));
vi.mock('../../client-web/shims/vrcx-storage.ts', () => ({ vrcxStorageTarget: sentinel('web VRCXStorage') }));
vi.mock('../../client-web/shims/webapi-target.ts', () => ({ webApiTarget: sentinel('web WebApi') }));
vi.mock('../../client-desktop/shims/entity-cache-target.ts', () => ({
    entityCacheTarget: sentinel('desktop EntityCache')
}));
vi.mock('../../client-desktop/shims/install-link.ts', () => ({
    installDesktopLink: mocks.installDesktopLink.mockImplementation(() => ({ start: mocks.startLink }))
}));
vi.mock('../../client-desktop/shims/update-service.ts', () => ({ updateService: sentinel('desktop updateService') }));
vi.mock('../../client-desktop/shims/user-cache-target.ts', () => ({ userCacheTarget: sentinel('desktop UserCache') }));
vi.mock('../../client-desktop/shims/webapi-target.ts', () => ({ webApiTarget: sentinel('desktop WebApi') }));

const { installWebGlobals } = await import('../../client-web/shims/install-globals.ts');
const { installDesktopGlobals } = await import('../../client-desktop/shims/install-globals.ts');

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

describe("the web client's WebApi", () => {
    it('answers the pipeline token request itself, with no RPC', async () => {
        const { webApiTarget } = await vi.importActual<typeof import('../../client-web/shims/webapi-target.ts')>(
            '../../client-web/shims/webapi-target.ts'
        );
        window.WebApi = webApiTarget;
        const reply = await window.WebApi.Execute({ url: 'https://api.vrchat.cloud/api/1/auth', method: 'GET' });
        expect(JSON.parse(reply.Item2)).toEqual({ ok: true, token: 'headless' });
        expect(mocks.rpcCall).not.toHaveBeenCalled();
    });
});

describe("the desktop client's WebApi", () => {
    it('answers the pipeline token request itself, with no RPC', async () => {
        const { webApiTarget } = await vi.importActual<typeof import('../../client-desktop/shims/webapi-target.ts')>(
            '../../client-desktop/shims/webapi-target.ts'
        );
        const reply = await webApiTarget.Execute({ url: 'https://api.vrchat.cloud/api/1/auth', method: 'GET' });
        expect(JSON.parse(reply.Item2)).toEqual({ ok: true, token: 'headless' });
        expect(mocks.rpcCall).not.toHaveBeenCalled();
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
        // On the sync link, started at once: the main process holds the session.
        expect(mocks.installDesktopLink).toHaveBeenCalled();
        expect(mocks.startLink).toHaveBeenCalled();
        expect(mocks.installUnhandledRejectionReporting).toHaveBeenCalled();
    });

    // A preload from before the device channel has no outbox calls: the game log must then stay with the native
    // LogWatcher, as it was, rather than go to a reader that cannot store it.
    it('keeps the native LogWatcher when the preload has no device channel', () => {
        const nativeLogWatcher = { native: 'LogWatcher' };
        window.LogWatcher = nativeLogWatcher;
        mocks.installDeviceReader.mockClear();
        installDesktopGlobals();
        expect(window.LogWatcher).toBe(nativeLogWatcher);
        expect(mocks.installDeviceReader).not.toHaveBeenCalled();
    });

    it('installs the device reader over the native LogWatcher, and says hello again when the link reconnects', async () => {
        const nativeLogWatcher = { native: 'LogWatcher' };
        window.LogWatcher = nativeLogWatcher;
        window.vrcxDesktopAgent = { outboxRead: vi.fn() };
        mocks.installDesktopLink.mockClear();
        try {
            installDesktopGlobals();
        } finally {
            delete window.vrcxDesktopAgent;
        }
        expect(window.LogWatcher).toEqual({ sentinel: 'device reader' });
        expect(mocks.installDeviceReader).toHaveBeenCalledWith(expect.objectContaining({ native: nativeLogWatcher }));

        const { wrapActions } = mocks.installDesktopLink.mock.calls[0][0];
        const onStateChange = vi.fn();
        const actions = wrapActions({ onStateChange });
        actions.onStateChange('reconnecting');
        actions.onStateChange('connected');
        expect(onStateChange).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    });

    it("proxies LogWatcher to the agent's hosted device channel when a page is attached", async () => {
        window.LogWatcher = { native: 'LogWatcher' };
        const hosted = {
            hostedDeviceChannel: true,
            headlessStateHost: false,
            logWatcherGet: vi.fn(async () => [['log', 'date', 'location', 'wrld']]),
            logWatcherGetLogLines: vi.fn(async () => ['line']),
            logWatcherSetDateTill: vi.fn(async () => undefined),
            logWatcherReset: vi.fn(async () => undefined),
            logWatcherGetNotificationLog: vi.fn(async () => ['notification'])
        };
        window.vrcxDesktopAgent = hosted;
        try {
            installDesktopGlobals();
            expect(mocks.installDeviceReader).not.toHaveBeenCalled();
            expect(await window.LogWatcher.Get()).toEqual([['log', 'date', 'location', 'wrld']]);
            expect(await window.LogWatcher.GetLogLines()).toEqual(['line']);
            await window.LogWatcher.SetDateTill('2026-01-01');
            await window.LogWatcher.Reset();
            expect(await window.LogWatcher.GetNotificationLog('2026-01-01')).toEqual(['notification']);
            expect(hosted.logWatcherSetDateTill).toHaveBeenCalledWith('2026-01-01');
            expect(hosted.logWatcherReset).toHaveBeenCalled();
        } finally {
            delete window.vrcxDesktopAgent;
        }
    });

    it('gives a page with the headless state host attached an empty LogWatcher so it does not steal lines', async () => {
        window.LogWatcher = { native: 'LogWatcher' };
        window.vrcxDesktopAgent = { hostedDeviceChannel: true, headlessStateHost: true };
        try {
            installDesktopGlobals();
            expect(mocks.installDeviceReader).not.toHaveBeenCalled();
            expect(await window.LogWatcher.Get()).toEqual([]);
            expect(await window.LogWatcher.GetLogLines()).toEqual([]);
            expect(await window.LogWatcher.SetDateTill('2026-01-01')).toBeUndefined();
            expect(await window.LogWatcher.Reset()).toBeUndefined();
            expect(await window.LogWatcher.GetNotificationLog('since')).toEqual([]);
        } finally {
            delete window.vrcxDesktopAgent;
        }
    });

    it('leaves the native SQLite and WebApi alone in local mode, and checks for updates through the main process', async () => {
        const nativeWebApi = { native: 'WebApi' };
        const nativeSqlite = { native: 'SQLite' };
        window.WebApi = nativeWebApi;
        window.SQLite = nativeSqlite;
        delete window.UserCache;
        mocks.installDesktopLink.mockClear();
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
        expect(mocks.installDesktopLink).not.toHaveBeenCalled();
    });
});
