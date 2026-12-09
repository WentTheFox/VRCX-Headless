/**
 * Client-side `window.WebApi` (phase 4), installed by
 * `src/plugins/interopApi.js`'s `WEB` branch. `src/services/webapi.js`
 * (real, unmodified) is the only caller of this global — same seam the
 * server fills with `server/src/shims/webapi.ts`.
 *
 * `Execute` proxies the actual VRChat REST call through `/api/rpc`'s
 * `webapi` target (`server/src/rpc.ts`) rather than calling `fetch` against
 * `api.vrchat.cloud` directly — the browser has no VRChat session to use
 * even if CORS allowed the request (§1's ownership table: the cookie jar is
 * server-owned). This is also what makes CORS a non-issue for phase 4 at
 * all: the browser only ever talks to its own origin.
 *
 * `GetCookies`/`SetCookies`/`ClearCookies` are no-ops. Their only real
 * caller, `src/stores/auth.js`'s `savedCredentials` persistence, exists so
 * a *desktop* app restart doesn't require re-entering VRChat credentials —
 * the server already persists its own cookie jar (`server/src/cookies.ts`)
 * independent of any client, so there's nothing for a browser tab to do
 * here.
 */
import { AppDebug } from '../../vrcx/src/services/appConfig.js';
import { rpcCall } from './rpc-client.ts';

/**
 * The server answers a pipeline-token request (`GET <endpoint>/auth`)
 * itself, and the token is not used: upstream's socket is the link's
 * stand-in. Answering here, without a request, lets upstream open it even
 * while the server cannot be reached, so held frames are not stuck.
 */
const LOCAL_AUTH_REPLY = { Item1: 200, Item2: '{"ok":true,"token":"headless"}' };

/** A URL's origin and path, without a trailing slash, or null when it is not a URL. */
function originAndPath(url: string): string | null {
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
        return null;
    }
}

/** Whether a request is upstream's pipeline-token request: a `GET` of the API endpoint's own `/auth`. */
export function isPipelineTokenRequest(options: { url?: unknown; method?: unknown } | null | undefined): boolean {
    const method = typeof options?.method === 'string' ? options.method : 'GET';
    if (typeof options?.url !== 'string' || method.toUpperCase() !== 'GET') {
        return false;
    }
    const target = originAndPath(options.url);
    return target !== null && target === originAndPath(`${AppDebug.endpointDomain}/auth`);
}

export const webApiTarget = {
    async Execute(options) {
        if (isPipelineTokenRequest(options)) {
            return { ...LOCAL_AUTH_REPLY };
        }
        // §3.5's contract for the real WebApi.Execute (server/src/shims/webapi.ts)
        // is load-bearing here too: it must never throw, always resolving to
        // {Item1, Item2} even on failure, with Item2 a *string* — src/services/webapi.js:39
        // does `throw item.Item2` on failure, and request.js's $throw does
        // `JSON.stringify(error)` for anything that isn't already a string,
        // which silently collapses an Error object to '{}'. rpcCall throws a
        // plain Error on an RPC-level failure (the right behaviour for the
        // db/config targets), so that has to be caught and re-wrapped here
        // rather than left to propagate as a rejected promise.
        try {
            return await rpcCall('webapi', 'Execute', [options]);
        } catch (err) {
            return { Item1: -1, Item2: err.message ?? String(err) };
        }
    },
    async GetCookies() {
        return '';
    },
    async SetCookies() {},
    async ClearCookies() {}
};
