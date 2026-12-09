/**
 * Relays the raw VRChat "user's group instances" REST response to
 * connected `/api/stream` clients, so their own `groupStore.groupInstances`
 * (the Groups sidebar — friends currently in a joinable group instance) gets
 * populated too. Today it never does: `src/stores/updateLoop.js` is the
 * *only* code path that calls `groupRequest.getUsersGroupInstances()` +
 * `handleGroupUserInstances()` (both real, unmodified upstream — the
 * coordinator, `src/coordinators/groupCoordinator.js`, and the loop itself),
 * and that loop is a deliberate permanent no-op on every client
 * (`client-web/shims/update-loop.ts`, `client-desktop/shims/update-loop.ts`)
 * by the seam table's own design — "server owns the one real loop, not one
 * per client". So this one piece of server-computed, in-memory-only Pinia
 * state never reaches any client, unlike everything else `database.*`
 * persists.
 *
 * ## Why tap `WebApiShim.Execute`, not `updateLoop.js`/`groupCoordinator.js`
 *
 * Both of those are real, unmodified upstream files — editing either to add
 * a broadcast call would be an avoidable `src/` edit invariants 2/3
 * disfavor when an alias/tap is available. `WebApiShim`
 * (`server/src/shims/webapi.ts`) is entirely ours — the seam table's own
 * designated VRChat-HTTP boundary — so wrapping its `Execute` method here,
 * matched by URL to exactly one REST endpoint
 * (`users/{id}/instances/groups`), is the smallest hook with zero risk to
 * any other call. Same spirit as `pipeline-relay.ts`'s `WebSocket`-
 * constructor tap: intercept at *our* seam, not upstream's call site.
 *
 * ## Wire format
 *
 * The relayed payload is sent over the *same* `/api/stream` connection as
 * real VRChat pipeline frames (`server/src/http-server.ts`), shaped to look
 * like one (`{type, content}`, `content` JSON-*string*-encoded — matching
 * the real wire format's double-encoding, not just its top-level shape) so
 * `src/services/websocket.js`'s own unmodified `handlePipeline` sees a
 * well-formed frame with an unrecognized `type` and just
 * `console.log`s "Unknown pipeline type" — harmless, not a special-cased
 * bypass of the real client's own message handling. The actual work happens
 * in a *second*, independent listener the client installs the same way this
 * file does: tapping the `WebSocket` constructor to add an extra
 * `addEventListener('message', …)`, proven side-effect-free alongside
 * `websocket.js`'s own `.onmessage` by `pipeline-relay.ts`'s own doc
 * comment.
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
