/**
 * Puts the desktop client on the sync link, as `client-web/shims/install-link.ts`
 * does the web client, with the Electron transport: upstream's pipeline
 * socket becomes the link's stand-in, and the main process relays
 * `/api/sync` and every RPC.
 */
import type { LinkActions } from '../../shared/link/actions.ts';
import { createLink, type Link } from '../../shared/link/link.ts';
import { createPipelineStandIn, STAND_IN_SENTINEL } from '../../shared/link/stand-in.ts';
import { createElectronTransport, type DesktopSyncAgent } from '../../shared/link/transport-electron.ts';
import { AppDebug } from '../../vrcx/src/services/appConfig.js';
import { loadGroupInstancesOnSignIn, setPipelineConnected } from '../../client-web/shims/link-actions.ts';
import { clientId, setRpcLink } from './agent-rpc.ts';
import { rowRouter } from './database.ts';
import { buildDesktopLinkActions } from './link-actions.ts';

export function installDesktopLink({
    agent = window.vrcxDesktopAgent as DesktopSyncAgent,
    validate = false,
    wrapActions = (actions) => actions
}: {
    agent?: DesktopSyncAgent;
    validate?: boolean;
    /** Lets a test harness watch the actions the link calls. */
    wrapActions?: (actions: LinkActions) => LinkActions;
} = {}): Link {
    let link: Link | null = null;
    const standIn = createPipelineStandIn({
        NativeWebSocket: globalThis.WebSocket,
        onHoldOverflow: () => link?.requestResync(),
        onOpened: () => void setPipelineConnected(link?.state === 'connected').catch(() => {})
    });
    const actions = wrapActions(buildDesktopLinkActions({ standIn }));
    link = createLink({
        transport: createElectronTransport(agent),
        actions,
        clientId,
        validate,
        debugState: () => rowRouter.debugState()
    });
    loadGroupInstancesOnSignIn(() => actions.loadGroupInstances());
    setRpcLink(link);
    globalThis.WebSocket = standIn.WebSocket as unknown as typeof WebSocket;
    AppDebug.websocketDomain = STAND_IN_SENTINEL;
    globalThis.addEventListener?.('online', () => link.nudge());
    return link;
}
