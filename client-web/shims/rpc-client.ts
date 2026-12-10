/**
 * Shared `POST /api/rpc` helper for every web client shim (`database.ts`,
 * `config.ts`, `webapi-target.ts`): calls go through the sync link
 * (`shared/link`), which encodes them with `shared/protocol/codec.ts` and
 * refuses them while the client and server speak different protocols.
 * Until the page installs its link, calls go through one of their own.
 */
import type { Link, RpcTarget } from '../../shared/link/link.ts';
import { createLink } from '../../shared/link/link.ts';
import { createBrowserTransport } from '../../shared/link/transport-browser.ts';

/**
 * Identifies this page to the server so settings sync (`config-sync.ts`) does
 * not echo this client's own writes back to it. One per page load, so two tabs
 * count as two clients.
 */
export const clientId = (globalThis.crypto?.randomUUID?.() ?? `c${Math.random().toString(36).slice(2)}${Date.now()}`)
    .replaceAll(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);

let link: Link | null = null;

/** The link calls go through: the page's, once it is installed. */
export function setRpcLink(next: Link) {
    link = next;
}

const noop = () => {};

/** A link used only for its RPC, never started: nothing in it is called but the transport. */
function rpcOnlyLink(): Link {
    return createLink({
        transport: createBrowserTransport(),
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
