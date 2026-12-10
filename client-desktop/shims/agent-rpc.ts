/**
 * Shared `/api/rpc` helper for every `client-desktop` shim (`database.ts`,
 * `config.ts`, `webapi-target.ts`): the desktop counterpart of
 * `client-web/shims/rpc-client.ts`. Calls go through the sync link
 * (`shared/link`) and its Electron transport, which hands the encoded body
 * to the main process (`window.vrcxDesktopAgent.rpc`): a renderer `fetch`
 * to the server's remote origin would hit CORS, and only the main process
 * holds the server token.
 *
 * The link encodes arguments with `shared/protocol/codec.ts`, a JSON round
 * trip with `Map`, `Set` and `undefined` tagged. That also strips Vue's
 * reactive proxies, which Electron's structured clone cannot copy across
 * the context bridge ("An object could not be cloned").
 */
import type { Link, RpcTarget } from '../../shared/link/link.ts';
import { createLink } from '../../shared/link/link.ts';
import { createElectronTransport } from '../../shared/link/transport-electron.ts';

/**
 * Names this renderer to the server, so settings sync does not echo its
 * own writes back to it. One per page load.
 */
export const clientId = (globalThis.crypto?.randomUUID?.() ?? `c${Math.random().toString(36).slice(2)}${Date.now()}`)
    .replaceAll(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);

let link: Link | null = null;

/** The link calls go through: the renderer's, once it is installed. */
export function setRpcLink(next: Link) {
    link = next;
}

/** The installed link's state, or null before one is installed. */
export function rpcLinkState(): Link['state'] | null {
    return link?.state ?? null;
}

const noop = () => {};

/** A link used only for its RPC, never started. */
function rpcOnlyLink(): Link {
    return createLink({
        transport: createElectronTransport(window.vrcxDesktopAgent),
        clientId,
        actions: {
            applyVrcFrame: noop,
            applyConfig: noop,
            applyObserved: noop,
            applyNotification: noop,
            applyNotice: noop,
            applyRow: noop,
            applyChanged: noop,
            setPipelineConnected: noop,
            isSignedIn: () => false,
            onStateChange: noop,
            interimCatchUp: noop,
            toast: noop,
            onProtocolMismatch: noop,
            onSessionEnded: noop
        }
    });
}

/** @param extra Fields sent beside the arguments: `base` for a whole-value config write */
export function rpcCall(target: RpcTarget, method: string, args: any[] = [], extra?: { base?: number }): Promise<any> {
    link ??= rpcOnlyLink();
    return link.rpc(target, method, args, extra);
}
