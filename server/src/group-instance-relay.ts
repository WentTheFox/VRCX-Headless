/**
 * Hands the raw VRChat "user's group instances" REST response to the sync
 * hub, which publishes it to clients as an `observed` message
 * (`server/src/http-server.ts`), so their own `groupStore.groupInstances`
 * (the Groups sidebar: friends in a joinable group instance) fills too.
 * Otherwise it never would: `src/stores/updateLoop.js` is the only code
 * path that calls `groupRequest.getUsersGroupInstances()` and
 * `handleGroupUserInstances()`, and that loop runs only on the server
 * (`client-web/shims/update-loop.ts`, `client-desktop/shims/update-loop.ts`).
 *
 * ## Why tap `WebApiShim.Execute`, not `updateLoop.js`/`groupCoordinator.js`
 *
 * Both are upstream files, and editing either to add a broadcast would be
 * an avoidable upstream edit when a tap is available. `WebApiShim`
 * (`server/src/shims/webapi.ts`) is ours, the server's VRChat-HTTP seam, so
 * wrapping its `Execute`, matched by URL to exactly one REST endpoint
 * (`users/{id}/instances/groups`), is the smallest hook with no risk to any
 * other call.
 */
import { EventEmitter } from 'node:events';

export const groupInstanceRelay = new EventEmitter();

const GROUP_INSTANCES_URL_MARKER = '/instances/groups';

export function installGroupInstanceRelay(webApiInstance: import('./shims/webapi.ts').WebApiShim) {
    if ((webApiInstance as any).__vrcxGroupInstanceRelayPatched) {
        return;
    }
    (webApiInstance as any).__vrcxGroupInstanceRelayPatched = true;
    const originalExecute = webApiInstance.Execute.bind(webApiInstance);
    // Every argument goes through: a client's Execute carries its RPC policy
    // second, and dropping it would run the client's request as the server's.
    webApiInstance.Execute = async (...args) => {
        const result = await originalExecute(...args);
        const [options] = args;
        if (
            result.Item1 !== -1 &&
            typeof options?.url === 'string' &&
            options.url.includes(GROUP_INSTANCES_URL_MARKER)
        ) {
            try {
                groupInstanceRelay.emit('update', JSON.parse(result.Item2));
            } catch {
                // Malformed body — best-effort relay; the real caller
                // (handleGroupUserInstances, via the normal in-process flow)
                // still gets this response and handles it the usual way.
            }
        }
        return result;
    };
}
