/**
 * Installs `window.WebApi`, the other half of the two-global contract
 * `src/services/webapi.js` (real, unmodified) depends on alongside
 * `window.SQLite` (installed by `server/src/db/database.ts`'s `openDatabase`).
 *
 * `server/src/vrchat.js` used to do this itself, as part of building its own
 * `VRChatSession`. Phase 2b step 7 deletes that scaffold in favour of the
 * real stores driving `request.js`/`webapi.js` directly, but something still
 * has to install the global before any of that real code runs — this is
 * that something, factored out on its own since `server/src/db/database.ts` also
 * serves the DB-only CLI commands, which need `window.SQLite` but have no
 * use for a VRChat session at all.
 */
import { CookieStore } from './cookies.ts';
import { getFreshEntity, getStoredEntity } from './entity-cache.ts';
import { installWebApiGlobal, WebApiShim } from './shims/webapi.ts';
import { getStoredUser } from './user-cache.ts';

/** The jar `installWebApi` attached, for the last save at shutdown. */
let installedCookies: CookieStore | null = null;

/**
 * Saves the cookie jar if it changed since its last save. At shutdown this
 * runs before the database stops accepting writes: a save queued behind
 * another would otherwise be refused, and a session VRChat just refreshed lost.
 */
export function flushCookies(): Promise<void> {
    return installedCookies?.save() ?? Promise.resolve();
}

export async function installWebApi(
    handle: import('./db/database.ts').DatabaseHandle,
    { userAgent }: { userAgent: string }
): Promise<{ webApi: WebApiShim; cookies: CookieStore }> {
    const cookies = await (await new CookieStore().attach(handle.sql)).load();
    installedCookies = cookies;
    const webApi = installWebApiGlobal(new WebApiShim({ cookies, userAgent }));
    // The same lookups clients reach through the `usercache` and `entitycache`
    // RPC targets, for the server's own copy of `src/api/queryRequest.ts` and
    // `src/api/world.ts`/`avatar.ts`.
    globalThis.UserCache = { get: getStoredUser };
    globalThis.EntityCache = { get: getStoredEntity, getFresh: getFreshEntity };
    return { webApi, cookies };
}
