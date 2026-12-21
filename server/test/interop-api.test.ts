/**
 * The fork's two branches in vrcx-patched/src/plugins/interopApi.js: the web client
 * installs its own globals, the Electron client installs the server-backed
 * overrides after upstream's native bindings.
 *
 * Tested here rather than in the vrcx-patched/ suite: that suite compiles `WINDOWS`
 * to `true` (and `WEB` to `false`), which removes both branches before a test
 * could reach them. This suite defines `WINDOWS` as `false` and leaves `WEB`
 * a runtime global.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    installWebGlobals: vi.fn(),
    installDesktopGlobals: vi.fn(),
    configInit: vi.fn(async () => {}),
    jsonStorage: vi.fn()
}));

vi.mock('../../client-web/shims/install-globals.ts', () => ({ installWebGlobals: mocks.installWebGlobals }));
vi.mock('../../client-desktop/shims/install-globals.ts', () => ({
    installDesktopGlobals: mocks.installDesktopGlobals
}));
vi.mock('../../vrcx-patched/src/services/config.js', () => ({
    default: { init: mocks.configInit, setString: vi.fn(async () => {}) }
}));
vi.mock('../../vrcx-patched/src/services/jsonStorage.js', () => ({ default: mocks.jsonStorage }));
vi.mock('../../vrcx-patched/src/ipc-electron/interopApi.js', () => ({
    default: { AppApiElectron: { SetUserAgent: vi.fn() }, VRCXStorage: { native: true } }
}));

const { initInteropApi } = await import('../../vrcx-patched/src/plugins/interopApi.js');

describe('initInteropApi (fork branches)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('localStorage', {
            removeItem: vi.fn(),
            getItem: vi.fn()
        });
        vi.stubGlobal('AppApi', { SetUserAgent: vi.fn() });
        vi.stubGlobal('VRCXStorage', {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('installs the web client globals when WEB', async () => {
        vi.stubGlobal('WEB', true);
        await initInteropApi();
        expect(mocks.installWebGlobals).toHaveBeenCalledOnce();
        expect(mocks.installDesktopGlobals).not.toHaveBeenCalled();
        // The web VRCXStorage shim has the array/object helpers itself.
        expect(mocks.jsonStorage).not.toHaveBeenCalled();
        expect(AppApi.SetUserAgent).toHaveBeenCalledOnce();
    });

    it('installs the desktop overrides after the native Electron bindings', async () => {
        vi.stubGlobal('WEB', false);
        await initInteropApi();
        expect(mocks.installDesktopGlobals).toHaveBeenCalledOnce();
        expect(mocks.installWebGlobals).not.toHaveBeenCalled();
        expect(mocks.jsonStorage).toHaveBeenCalledOnce();
        expect(AppApi.SetUserAgent).toHaveBeenCalledOnce();
    });
});
