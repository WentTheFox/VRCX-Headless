/**
 * Saved VRChat logins (`savedCredentials` in the config store, written by
 * upstream's `src/stores/auth.js`) stay on the server. A client reads a copy
 * with the password replaced by {@link PASSWORD_PLACEHOLDER}; when it logs in
 * with that placeholder, the server's `Execute` puts the stored password in
 * its place (`shims/webapi.ts`). A client's write is merged into the stored
 * value, so the placeholder never overwrites a password.
 *
 * The value is a JSON object of entries, each `{ user, loginParams: {
 * username, password, endpoint, websocket }, cookies }`. Older entries use
 * `loginParmas`; upstream renames it on read, and so does this module.
 */

/** Stands in for a stored password in what clients see. `encodeURIComponent` leaves it unchanged. */
export const PASSWORD_PLACEHOLDER = '__vrcx_headless_saved__';

/**
 * The failure of a login that carries the placeholder when the server cannot
 * complete it: nothing stored for that account there, or the primary password
 * is on. Its text must not contain "Invalid Username/Email or Password" or a
 * 401: either makes upstream's `relogin` delete the saved login.
 */
export const NO_SAVED_PASSWORD = 'No saved password for this account on the server';

/** The origin an entry with an empty endpoint logs in at, as upstream's default endpoint. */
const DEFAULT_ORIGIN = 'https://api.vrchat.cloud';

type Entry = Record<string, any>;

function parseEntries(raw: unknown): Record<string, Entry> {
    if (typeof raw !== 'string') {
        return {};
    }
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

/** Whether a client's value is a JSON object, the only shape upstream writes. */
export function isSavedCredentialsJson(raw: unknown): boolean {
    if (typeof raw !== 'string') {
        return false;
    }
    try {
        const parsed = JSON.parse(raw);
        return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
        return false;
    }
}

function loginParamsOf(entry: unknown): Record<string, any> {
    if (!entry || typeof entry !== 'object') {
        return {};
    }
    const params = (entry as Entry).loginParams ?? (entry as Entry).loginParmas;
    return params && typeof params === 'object' ? params : {};
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function userIdOf(entry: unknown): string | null {
    const id = (entry as Entry)?.user?.id;
    return typeof id === 'string' && id ? id : null;
}

/**
 * The placeholder stands in for any stored password, the primary password on
 * or off: an empty one would send upstream's `relogin` down the cookie path,
 * whose 401 deletes the saved login. With the primary password on, a login
 * with it fails with {@link NO_SAVED_PASSWORD} instead, which keeps it.
 *
 * @returns What a client may see, as JSON: per entry its `user`, and its
 *   `loginParams` username, endpoint and websocket, with the placeholder as the
 *   password where one is stored. `'{}'` for a value that is not a JSON object
 */
export function redactSavedCredentials(raw: unknown): string {
    const redacted: Record<string, Entry> = {};
    for (const [key, entry] of Object.entries(parseEntries(raw))) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const params = loginParamsOf(entry);
        const out: Entry = {};
        if ('user' in entry) {
            out.user = entry.user;
        }
        out.loginParams = {
            username: asString(params.username),
            password: asString(params.password) ? PASSWORD_PLACEHOLDER : '',
            endpoint: asString(params.endpoint),
            websocket: asString(params.websocket)
        };
        redacted[key] = out;
    }
    return JSON.stringify(redacted);
}

/**
 * The value to store when a client writes `incomingRaw` over `storedRaw`.
 * Clients may change saved logins as upstream allows (endpoint, websocket,
 * user, a typed password); every client is the signed-in owner. What the
 * merge guards is the stored password, which a client never sees:
 *
 * - A placeholder or empty password keeps the stored one only while the entry's username and endpoint origin are
 *   unchanged, so it is never sent to another host or as another login; otherwise it is dropped;
 * - Any other password replaces it, as upstream's login with "save credentials" does;
 * - The stored cookies are kept and the client's ignored (clients never see them);
 * - A stored entry the client left out is deleted.
 *
 * Entries are matched by `user.id`, since upstream re-keys legacy entries
 * from the login name to the user id (`migrateStoredUsers`), or by key for
 * an entry without one.
 *
 * @returns JSON in upstream's shape (`loginParams`), keyed as the client keyed it
 */
export function mergeSavedCredentials(storedRaw: unknown, incomingRaw: unknown): string {
    const storedEntries = parseEntries(storedRaw);
    const storedById = new Map<string, Entry>();
    for (const [key, entry] of Object.entries(storedEntries)) {
        const id = userIdOf(entry);
        // An id-keyed entry wins over a legacy name-keyed one for the same
        // user, as `migrateStoredUsers` keeps it.
        if (id && (!storedById.has(id) || key === id)) {
            storedById.set(id, entry);
        }
    }
    const merged: Record<string, Entry> = {};
    for (const [key, entry] of Object.entries(parseEntries(incomingRaw))) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const id = userIdOf(entry);
        const stored = id ? storedById.get(id) : Object.hasOwn(storedEntries, key) ? storedEntries[key] : undefined;
        const storedParams = loginParamsOf(stored);
        const params = loginParamsOf(entry);
        const username = asString(params.username);
        const endpoint = asString(params.endpoint);
        const incomingPassword = asString(params.password);
        let password = incomingPassword;
        if (!incomingPassword || incomingPassword === PASSWORD_PLACEHOLDER) {
            const origin = originOf(endpoint);
            const sameLogin =
                !!stored &&
                origin !== null &&
                asString(storedParams.username) === username &&
                originOf(asString(storedParams.endpoint)) === origin;
            password = sameLogin ? asString(storedParams.password) : '';
        }
        const { cookies: _ignored, loginParmas: _legacy, loginParams: _params, ...rest } = entry;
        const out: Entry = { ...rest, loginParams: { ...params, username, password, endpoint } };
        if (stored && typeof stored === 'object' && 'cookies' in stored) {
            out.cookies = stored.cookies;
        }
        merged[key] = out;
    }
    return JSON.stringify(merged);
}

function originOf(endpoint: string): string | null {
    if (!endpoint) {
        return DEFAULT_ORIGIN;
    }
    return URL.parse(endpoint)?.origin ?? null;
}

/**
 * @param requestOrigin The origin the login request goes to
 * @returns The stored password of the entry for `username` whose endpoint is
 *   at `requestOrigin`, with that entry's user id, or null if there is none or
 *   its password is empty
 */
export function findStoredLogin(
    storedRaw: unknown,
    username: string,
    requestOrigin: string
): { password: string; userId: string | null } | null {
    for (const entry of Object.values(parseEntries(storedRaw))) {
        const params = loginParamsOf(entry);
        if (asString(params.username) !== username || originOf(asString(params.endpoint)) !== requestOrigin) {
            continue;
        }
        const password = asString(params.password);
        if (password && password !== PASSWORD_PLACEHOLDER) {
            return { password, userId: userIdOf(entry) };
        }
    }
    return null;
}
