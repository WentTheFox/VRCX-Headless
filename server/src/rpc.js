/**
 * The generic `/api/rpc` dispatcher (phase 3). `database.*`
 * (`src/services/database/index.js`) and `configRepository.*`
 * (`src/services/config.js`) are both flat method-bag objects — ~190 and 12
 * methods respectively, per CLAUDE.md's seam table — which is exactly what
 * makes one generic dispatcher possible instead of per-method wiring.
 *
 * The authenticated session (`server/src/http-auth.js`) decides who may call
 * at all. On top of that, the `db` target refuses the facade methods only the
 * server may run (transactions, migrations) and clamps row limits
 * (`server/src/rpc-db-policy.js`). `target`/`method` are still validated defensively — a bad
 * request should reach a `{ ok: false }` response, not a crash, and
 * `constructor`/other non-function properties are rejected the same way an
 * unknown method name is.
 *
 * Return shape mirrors `server/src/shims/webapi.js`'s `{ Item1, Item2 }`
 * tuple in spirit — one error contract, not "sometimes throws, sometimes
 * rejects, sometimes returns null" — so a client-side RPC proxy only has to
 * handle it once.
 *
 * Phase 4 adds a third target, `webapi`, mapping to the already-installed
 * `globalThis.WebApi` (`server/src/webapi-init.js`) rather than anything on
 * `handle` — it's a single global instance, not per-database state. This is
 * how the web client's `Execute`/`GetCookies`/etc. calls (proxied from
 * `src/services/webapi.js`, unmodified, via a `window.WebApi` shim installed
 * client-side) actually reach VRChat: the browser never talks to
 * `api.vrchat.cloud` directly, only to this dispatcher, which runs with the
 * server's real cookie jar.
 *
 * A fourth target, `update`, backs the server-driven desktop updater
 * (`server/src/update-release.js`) — a single `getUpdateInfo()` method
 * returning this server's own fork version plus whichever GitHub release
 * matches it, so a connected desktop client can update itself to stay in
 * lockstep with the server it's talking to.
 */
import { createApiKey, listApiKeys, revokeApiKey, SCOPES } from './api-keys.js';
import { getFreshEntity, getStoredEntity } from './entity-cache.js';
import { log } from './log.js';
import { decodeRpcValue } from './rpc-codec.js';
import { limitDbArguments, refuseDbMethod } from './rpc-db-policy.js';
import { getUpdateInfo } from './update-release.js';
import { getStoredUser } from './user-cache.js';
import { checkForWebBundleUpdate } from './web-bundle.js';

/** @type {Record<string, (handle: import('./db.js').DatabaseHandle, options: { apiEnabled?: boolean }) => any>} */
const targets = {
    db: (handle) => handle.database,
    config: (handle) => handle.configRepository,
    webapi: () => globalThis.WebApi,
    update: () => ({
        async getUpdateInfo(options) {
            // Same trigger as GET /api/update-info, for the Settings page's
            // manual "Retry" — it bypasses the release cache, so this is also
            // how an operator forces a web-bundle check without the CLI.
            // Only `force` is taken from the client: `manual` is the CLI's
            // override of VRCX_WEB_BUNDLE_UPDATE=0, an operator-only switch.
            const force = options?.force === true;
            const info = await getUpdateInfo({ force });
            void checkForWebBundleUpdate({ force }).catch((err) => {
                // A failed bundle install must not fail the version answer
                // the client actually asked for.
                log.warn('Web client bundle update failed', {
                    message: err instanceof Error ? err.message : String(err)
                });
            });
            return info;
        }
    }),
    // Persistent user cache (`user-cache.js`): lets a client ask "does the
    // server already know this user?" before spending a VRChat API call.
    usercache: () => ({ get: getStoredUser }),
    // Persistent world/avatar cache (`entity-cache.js`): `getFresh` backs the
    // short cache-first read, `get` keeps rendering a world or avatar VRChat
    // now answers 403/404 for, from the last copy the server saw.
    entitycache: () => ({ get: getStoredEntity, getFresh: getFreshEntity }),
    // Key management for clients that already hold a session over this
    // channel (the desktop app's in-app dialog), the RPC twin of the
    // session-authenticated /api/keys routes. Absent unless the API is
    // enabled, so it reads as "not available" rather than half-working.
    apikeys: (handle, options) =>
        options.apiEnabled
            ? {
                  list: async () => ({
                      keys: await listApiKeys(handle),
                      scopes: SCOPES
                  }),
                  create: (input) => createApiKey(handle, input ?? {}),
                  revoke: (id) => revokeApiKey(handle, String(id))
              }
            : null
};

/**
 * @param {import('./db.js').DatabaseHandle} handle
 * @param {{ target?: unknown; method?: unknown; args?: unknown }} request
 * @param {{ apiEnabled?: boolean }} [options]
 * @returns {Promise<{ ok: true; result: any } | { ok: false; error: string }>}
 */
export async function dispatchRpc(handle, request, options = {}) {
    const { target, method, args } = request ?? {};

    // Own keys only: `target in targets` is also true for every name on
    // Object.prototype (`constructor`, `toString`, ...), and calling one of
    // those with the handle hands back an object that is not a target.
    if (typeof target !== 'string' || !Object.hasOwn(targets, target)) {
        return {
            ok: false,
            error: `Unknown RPC target: ${JSON.stringify(target)}`
        };
    }
    if (typeof method !== 'string') {
        return { ok: false, error: 'RPC method must be a string' };
    }
    const targetObject = targets[target](handle, options);
    if (!targetObject) {
        // Only reachable for 'webapi' if a caller wires up dispatchRpc
        // without installWebApi() having run first — 'db'/'config' always
        // exist on a successfully opened handle.
        return { ok: false, error: `RPC target not available: ${target}` };
    }
    const fn = targetObject[method];
    // `method in Object.prototype` catches `constructor`, `__proto__`,
    // `hasOwnProperty`, `toString`, etc. in one check — every real method on
    // `database`/`configRepository` is a call site's own name, never one of
    // these, so there is nothing legitimate this rejects. `typeof fn ===
    // 'function'` alone isn't enough: `typeof Object === 'function'` is
    // true, so a bare typeof check lets `constructor` straight through.
    if (method in Object.prototype || typeof fn !== 'function') {
        return {
            ok: false,
            error: `Unknown RPC method: ${target}.${method}`
        };
    }
    if (target === 'db') {
        const refusal = refuseDbMethod(method);
        if (refusal) {
            return { ok: false, error: refusal };
        }
    }
    // Undo the client's Map/Set/undefined tags (`rpc-codec.js`).
    const decodedArgs = Array.isArray(args) ? decodeRpcValue(args) : [];
    const callArgs = target === 'db' ? limitDbArguments(method, decodedArgs) : decodedArgs;

    try {
        const result = await fn.apply(targetObject, callArgs);
        return { ok: true, result: result === undefined ? null : result };
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
        };
    }
}
