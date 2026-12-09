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
 * Everything else here is untouched: AppApi/LogWatcher/Discord/
 * AssetBundleManager/AppApiVrElectron stay the real
 * InteropApi.* objects — VR overlay, Discord RPC, log tailing,
 * registry and screenshots are genuinely machine-local
 * capabilities that never touched the database or VRChat's API
 * in the first place, so the renderer's own direct native calls
 * keep working exactly as they do today. The *server* reaching
 * back into this same capability over the new agent channel
 * (server/src/agent.ts) is additional, not a replacement for
 * this.
 */
import { installUnhandledRejectionReporting } from '../../vrcx/src/shared/utils/unhandledRejectionReporting.js';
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
    void installDesktopLink().start();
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
