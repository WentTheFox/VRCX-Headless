/**
 * Fork: adjusts the desktop client's globals after upstream's Electron branch
 * of `src/plugins/interopApi.js` has installed the real `InteropApi`
 * objects. That branch calls this last, through a dynamic import so a
 * CefSharp build leaves `client-desktop/**` out of the bundle.
 *
 * In headless mode (the desktop's opt-in server mode; `./mode.ts`), phase 5:
 * the desktop build stops opening VRCX.sqlite3 and
 * talking to api.vrchat.cloud directly (§1's ownership table —
 * "the .NET side stops opening it entirely"), both now
 * server-owned exactly like the web client. window.SQLite is no
 * longer installed at all — nothing reaches it once
 * services/database and services/config are aliased away (see
 * client-desktop/aliases.ts), same fact phase 4 already proved
 * for the web client. window.WebApi becomes the RPC-backed
 * target (client-desktop/shims/webapi-target.ts), proxying the
 * real VRChat call through the server's /api/rpc `webapi`
 * target instead of InteropApi.WebApi's real .NET object.
 *
 * LogWatcher becomes the device reader (client-desktop/device/reader.ts),
 * which wraps the native object, hands upstream the same lines and copies
 * them to the device channel for the server. Everything else here is
 * untouched: AppApi/Discord/AssetBundleManager/AppApiVrElectron stay the
 * real InteropApi.* objects, since VR overlay, Discord RPC, registry and
 * screenshots are machine-local capabilities that never touched the
 * database or VRChat's API.
 */
import { installUnhandledRejectionReporting } from '../../vrcx/src/shared/utils/unhandledRejectionReporting.js';
import { currentDeviceChannel, installDeviceReader, type DesktopDeviceAgent } from '../device/reader.ts';
import { isLocalDesktopMode } from './mode.ts';
import { entityCacheTarget } from './entity-cache-target.ts';
import { installDesktopLink } from './install-link.ts';
import { updateService } from './update-service.ts';
import { userCacheTarget } from './user-cache-target.ts';
import { webApiTarget } from './webapi-target.ts';

export function installDesktopGlobals() {
    // Local mode is upstream's desktop app: its `SQLite`/`WebApi` stay, and
    // nothing here applies (no server to relay to, update through GitHub).
    if (isLocalDesktopMode()) {
        // The fork update check (Settings) has no server to ask; the main process asks GitHub.
        window.updateService = {
            getUpdateInfo: () => window.vrcxDesktopAgent.getLocalUpdateInfo()
        };
        return;
    }
    // Started at once: the main process already holds a session, or this page would not have loaded.
    void installDesktopLink({
        // The device channel says hello again whenever the sync link reconnects.
        wrapActions: (actions) => ({
            ...actions,
            onStateChange(state) {
                actions.onStateChange(state);
                if (state === 'connected') {
                    void currentDeviceChannel()?.then((channel) => channel?.sender.reconnect());
                }
            }
        })
    }).start();
    // The game log goes to the server through the device reader; a preload without the device channel keeps the
    // native LogWatcher. When an external agent already runs the device channel (the loopback bridge), the page
    // reads that channel's LogWatcher instead of starting a second reader over the same outbox.
    const hosted: any = window.vrcxDesktopAgent;
    if (hosted?.hostedDeviceChannel === true && window.LogWatcher) {
        if (hosted.headlessStateHost === true) {
            // The agent's state host consumes the device reader's lines for the local state; a page only mirrors
            // server state and rows, so it must not steal the reader's live lines or reset its cursor.
            window.LogWatcher = {
                Get: () => Promise.resolve([]),
                GetLogLines: () => Promise.resolve([]),
                SetDateTill: () => Promise.resolve(),
                Reset: () => Promise.resolve(),
                GetNotificationLog: () => Promise.resolve([])
            };
        } else {
            window.LogWatcher = {
                Get: () => hosted.logWatcherGet(),
                GetLogLines: () => hosted.logWatcherGetLogLines(),
                SetDateTill: (date) => hosted.logWatcherSetDateTill(date),
                Reset: () => hosted.logWatcherReset(),
                GetNotificationLog: (since) => hosted.logWatcherGetNotificationLog(since)
            };
        }
    } else {
        const agent = window.vrcxDesktopAgent as Partial<DesktopDeviceAgent> | undefined;
        if (typeof agent?.outboxRead === 'function' && window.LogWatcher) {
            window.LogWatcher = installDeviceReader({
                agent: agent as DesktopDeviceAgent,
                native: window.LogWatcher,
                game: window.AppApi,
                storage: window.VRCXStorage
            });
        }
    }
    window.UserCache = userCacheTarget;
    window.EntityCache = entityCacheTarget;
    window.WebApi = webApiTarget;
    // Upstream's branch installs InteropApi.SQLite; the .NET side no longer
    // opens the database, so nothing may reach it.
    delete window.SQLite;
    // The server-driven desktop updater (src/stores/vrcxUpdaterFork.js's
    // checkForForkUpdate): a new RPC-backed capability rather than a real
    // .NET object, see update-service.ts's own doc comment.
    window.updateService = updateService;
    installUnhandledRejectionReporting();
}
