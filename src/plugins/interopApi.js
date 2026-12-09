// @ts-nocheck
import InteropApi from '../ipc-electron/interopApi.js';
import configRepository from '../services/config.js';
import vrcxJsonStorage from '../services/jsonStorage.js';

async function migrateLocalStorage() {
    localStorage.removeItem('VRCX_recentActions');
    for (const key of Object.keys(localStorage)) {
        if (key.startsWith('vrcx:table:') || key.startsWith('reka:') || key === 'VRCX_MutualGraphExcludedFriends') {
            await configRepository.setString(key, localStorage.getItem(key));
            localStorage.removeItem(key);
        }
    }
}

export async function initInteropApi(isVrOverlay = false) {
    if (isVrOverlay) {
        if (WINDOWS) {
            await CefSharp.BindObjectAsync('AppApiVr');
        } else {
            // @ts-ignore
            window.AppApiVr = InteropApi.AppApiVrElectron;
        }
    } else {
        // #region | Init Cef C# bindings
        if (WINDOWS) {
            await CefSharp.BindObjectAsync(
                'AppApi',
                'WebApi',
                'VRCXStorage',
                'SQLite',
                'LogWatcher',
                'Discord',
                'AssetBundleManager'
            );
        } else if (WEB) {
            // Fork: the web client's globals (client-web/shims/install-globals.js).
            const { installWebGlobals } = await import('../../client-web/shims/install-globals.js');
            installWebGlobals();
        } else {
            window.AppApi = InteropApi.AppApiElectron;
            window.WebApi = InteropApi.WebApi;
            window.VRCXStorage = InteropApi.VRCXStorage;
            window.SQLite = InteropApi.SQLite;
            window.LogWatcher = InteropApi.LogWatcher;
            window.Discord = InteropApi.Discord;
            window.AssetBundleManager = InteropApi.AssetBundleManager;
            window.AppApiVrElectron = InteropApi.AppApiVrElectron;
            // Fork: server-backed overrides (client-desktop/shims/install-globals.js).
            const { installDesktopGlobals } = await import('../../client-desktop/shims/install-globals.js');
            installDesktopGlobals();
        }

        await configRepository.init();
        await migrateLocalStorage();
        if (!WEB) {
            // The web client's VRCXStorage shim already implements
            // GetArray/SetArray/GetObject/SetObject natively — this
            // wrapper exists only to bolt those onto the native
            // Electron/CEF binding, which lacks them.
            new vrcxJsonStorage(VRCXStorage);
        }

        AppApi.SetUserAgent();
    }
}
