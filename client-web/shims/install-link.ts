/**
 * Puts the web client on the sync link: upstream's pipeline socket becomes
 * the link's stand-in (`AppDebug.websocketDomain` is pointed at its
 * sentinel), and the link carries the server's events over `/api/sync` and
 * every RPC. Installed before the app loads; started once the session
 * exists, since the server refuses a socket without one.
 */
import type { LinkActions } from '../../shared/link/actions.ts';
import { createLink, type Link } from '../../shared/link/link.ts';
import { createPipelineStandIn, pinPipelineAddress } from '../../shared/link/stand-in.ts';
import { createBrowserTransport } from '../../shared/link/transport-browser.ts';
import { AppDebug } from '../../vrcx-patched/src/services/appConfig.js';
import { rowRouter } from './database.ts';
import { buildWebLinkActions, loadGroupInstancesOnSignIn, setPipelineConnected } from './link-actions.ts';
import { clientId, setRpcLink } from './rpc-client.ts';
import { serverTempAutoAccept } from './temp-auto-accept.ts';

/** A reload at most this often on a protocol mismatch, so a server serving a stale bundle cannot loop the page. */
const MISMATCH_RELOAD_INTERVAL_MS = 60_000;
const MISMATCH_RELOAD_KEY = 'vrcx-sync-mismatch-reload';
const MISMATCH_BANNER_ID = 'vrcx-sync-mismatch';

export const MISMATCH_MESSAGE =
    'This page and the VRCX server run different versions, and reloading did not load a matching page. ' +
    'Nothing can be loaded or saved until they match: update the server, or clear the browser cache, then reload.';

/**
 * Says so on the page, for as long as the link refuses every request. Plain
 * markup, not a toast: the mismatch can come before the app has mounted.
 */
function showMismatchBanner() {
    const body = globalThis.document?.body;
    if (!body || globalThis.document.getElementById(MISMATCH_BANNER_ID)) {
        return;
    }
    const banner = globalThis.document.createElement('div');
    banner.id = MISMATCH_BANNER_ID;
    banner.setAttribute('role', 'alert');
    banner.textContent = MISMATCH_MESSAGE;
    banner.style.cssText =
        'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px 16px;' +
        'background:#b91c1c;color:#fff;font:14px/1.4 system-ui,sans-serif;text-align:center';
    body.append(banner);
}

function reloadForNewBundle() {
    const last = Number(globalThis.sessionStorage?.getItem(MISMATCH_RELOAD_KEY) ?? 0);
    if (Date.now() - last < MISMATCH_RELOAD_INTERVAL_MS) {
        console.error('The server speaks another sync protocol, and reloading did not fix it');
        showMismatchBanner();
        return;
    }
    globalThis.sessionStorage?.setItem(MISMATCH_RELOAD_KEY, String(Date.now()));
    globalThis.location.reload();
}

export function installLink({
    WebSocketImpl = globalThis.WebSocket,
    validate = false,
    wrapActions = (actions) => actions
}: {
    WebSocketImpl?: typeof WebSocket;
    validate?: boolean;
    /** Lets a test harness watch the actions the link calls. */
    wrapActions?: (actions: LinkActions) => LinkActions;
} = {}): Link {
    let link: Link | null = null;
    const standIn = createPipelineStandIn({
        NativeWebSocket: WebSocketImpl,
        onHoldOverflow: () => link?.requestResync(),
        onOpened: () => void setPipelineConnected(link?.state === 'connected').catch(() => {})
    });
    const actions = wrapActions(
        buildWebLinkActions({
            standIn,
            rowRouter,
            tempAutoAccept: serverTempAutoAccept,
            // The server serves the bundle of its own version, so a reload loads a matching client.
            onProtocolMismatch: reloadForNewBundle,
            // As a refused session does at start-up: the page asks for a code again.
            onSessionEnded: () => globalThis.location.reload()
        })
    );
    link = createLink({
        transport: createBrowserTransport({ WebSocketImpl }),
        actions,
        clientId,
        validate,
        debugState: () => rowRouter.debugState()
    });
    loadGroupInstancesOnSignIn(() => actions.loadGroupInstances());
    setRpcLink(link);
    globalThis.WebSocket = standIn.WebSocket as unknown as typeof WebSocket;
    pinPipelineAddress(AppDebug);
    globalThis.addEventListener?.('online', () => link.nudge());
    return link;
}
