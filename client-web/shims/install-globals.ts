/**
 * Fork: installs the web client's globals; `src/plugins/interopApi.js` calls
 * this from its `WEB` branch, through a dynamic import so Electron builds
 * leave `client-web/**` out of the bundle.
 *
 * Phase 4: no native/Electron bindings exist at all — every
 * global here is a client-web shim proxying to the server's
 * /api/rpc dispatcher instead. window.SQLite is deliberately
 * not installed: nothing reaches it once services/database and
 * services/config are aliased away (see the Vite alias map
 * under PLATFORM=web). LogWatcher/AssetBundleManager are stubbed
 * (found live: unconditional boot-/dialog-time calls threw a
 * bare ReferenceError otherwise — see those shims' own doc
 * comments). Discord is a desktop-only capability with no web
 * equivalent and, unlike the two above, isn't reached from any
 * unconditional call site — left unset on purpose rather than
 * stubbed speculatively.
 */
import { installUnhandledRejectionReporting } from '../../vrcx-patched/src/shared/utils/unhandledRejectionReporting.js';
import { appApiTarget } from './app-api.ts';
import { assetBundleManagerTarget } from './asset-bundle-manager.ts';
import { entityCacheTarget } from './entity-cache-target.ts';
import { logWatcherTarget } from './log-watcher.ts';
import { installSpeechSynthesisFallback } from './speech-synthesis.ts';
import { userCacheTarget } from './user-cache-target.ts';
import { vrcxStorageTarget } from './vrcx-storage.ts';
import { webApiTarget } from './webapi-target.ts';

export function installWebGlobals() {
    window.UserCache = userCacheTarget;
    window.EntityCache = entityCacheTarget;
    window.WebApi = webApiTarget;
    window.AppApi = appApiTarget;
    window.VRCXStorage = vrcxStorageTarget;
    window.LogWatcher = logWatcherTarget;
    window.AssetBundleManager = assetBundleManagerTarget;
    installSpeechSynthesisFallback();
    installUnhandledRejectionReporting();
}
