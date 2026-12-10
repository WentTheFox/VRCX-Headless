/**
 * What a client may ask of `/api/rpc` (`server/src/rpc.ts`), as plain data
 * and small pure checks. The server's own in-process callers use the same
 * objects directly and are not restricted; only calls arriving over RPC are.
 *
 * - Methods: every target has an allow-list, and a method not on it gets the same `Unknown RPC method` error as a
 *   misspelt one. The `db` target follows the database manifest, through `http/rpc-db-policy.ts`.
 * - Config keys are compared lowercased, as `configRepository` stores them, so a case variant cannot slip past. A
 *   server-only key reads as the caller's default and cannot be written. A read-only key reads as stored (or as its
 *   override) and a write to it is ignored or refused.
 * - Every config value a client reads, over a getter or in a settings-change frame, comes through
 *   {@link readConfigForClient} or the same key rules, so a secret has one place to be kept back. Saved logins are read
 *   redacted and written by merging (`saved-credentials.ts`).
 */
import * as access from '../../shared/protocol/access.ts';
import {
    SETTINGS_KEYS_BY_KEY,
    type SettingsShape,
    type SettingsValueType
} from '../../shared/protocol/settings-keys.ts';
import { storedFormOf } from './config-stored-form.ts';
import { log } from './log.ts';
import { findStoredLogin, redactSavedCredentials } from './saved-credentials.ts';
import { isClientUpdateRepoAllowed, REPO_CONFIG_KEY } from './update-release.ts';

// The shared lists themselves, typed as plain strings for the checks below.
export const WEBAPI_METHODS: readonly string[] = access.WEBAPI_METHODS;
export const CONFIG_GETTERS: readonly string[] = access.CONFIG_GETTERS;
export const CONFIG_SETTERS: readonly string[] = access.CONFIG_SETTERS;
export const CONFIG_METHODS: readonly string[] = access.CONFIG_METHODS;
export const UPDATE_METHODS: readonly string[] = access.UPDATE_METHODS;
export const USERCACHE_METHODS: readonly string[] = access.USERCACHE_METHODS;
export const ENTITYCACHE_METHODS: readonly string[] = access.ENTITYCACHE_METHODS;
export const APIKEYS_METHODS: readonly string[] = access.APIKEYS_METHODS;
export const REQUEST_METHODS: readonly string[] = access.REQUEST_METHODS;
export const TEMP_AUTO_ACCEPT_METHODS: readonly string[] = access.TEMP_AUTO_ACCEPT_METHODS;

/**
 * Per target, the methods a client may call: the shared lists themselves, so
 * the request schema and this check read one array. `db` is decided by
 * `http/rpc-db-policy.ts` instead.
 */
export const CLIENT_TARGET_METHODS: Readonly<Record<string, readonly string[]>> = {
    webapi: WEBAPI_METHODS,
    config: CONFIG_METHODS,
    update: UPDATE_METHODS,
    usercache: USERCACHE_METHODS,
    entitycache: ENTITYCACHE_METHODS,
    apikeys: APIKEYS_METHODS,
    request: REQUEST_METHODS,
    tempAutoAccept: TEMP_AUTO_ACCEPT_METHODS
};

/**
 * Calls whose reply must never be written to the request record, because it
 * carries a secret: a new API key, shown once. A repeat of one is told it was
 * done, without the reply.
 */
export const DO_NOT_STORE_METHODS: readonly string[] = ['apikeys.create'];

/**
 * Whether `url` is one of VRChat's sign-in routes (`auth` and below), whose
 * replies may carry a credential: on VRChat itself, or under the server's
 * configured endpoint, compared as {@link isAuthRoute} compares them.
 *
 * @param endpointDomain The server's `AppDebug.endpointDomain`
 */
export function isCredentialRoute(url: unknown, endpointDomain: string): boolean {
    const parsed = typeof url === 'string' ? URL.parse(url) : null;
    if (!parsed) {
        return false;
    }
    const path = normalizeRoutePath(parsed.pathname);
    const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
    if (under(VRCHAT_AUTH_PATH)) {
        return true;
    }
    const own = URL.parse(endpointDomain);
    return !!own && parsed.origin === own.origin && under(normalizeRoutePath(`${own.pathname}/auth`));
}

/**
 * Whether the reply to this call must not be stored in the request record.
 *
 * @param endpointDomain The server's `AppDebug.endpointDomain`
 */
export function isDoNotStore(target: string, method: string, args: unknown[], endpointDomain: string): boolean {
    if (DO_NOT_STORE_METHODS.includes(`${target}.${method}`)) {
        return true;
    }
    if (target === 'webapi' && method === 'Execute') {
        return isCredentialRoute((args[0] as { url?: unknown } | undefined)?.url, endpointDomain);
    }
    return false;
}

/**
 * Whether a client may call `method` on `target`. For `db`, every facade
 * method is a candidate (`Object.prototype` names never are), and
 * `http/rpc-db-policy.ts` then refuses, with its own error, what the database manifest does not let a client call.
 */
export function isMethodAllowed(target: string, method: string): boolean {
    if (target === 'db') {
        return !(method in Object.prototype);
    }
    return Object.hasOwn(CLIENT_TARGET_METHODS, target) && CLIENT_TARGET_METHODS[target].includes(method);
}

/** The form `configRepository` stores a key in (`src/services/config.js`). */
export function normalizeConfigKey(key: unknown): string {
    return String(key).toLowerCase();
}

/**
 * The server's own secrets. A database import carries these over from the
 * database it replaces (`db/import.ts`).
 */
export const SERVER_SECRET_CONFIG_KEYS: readonly string[] = [
    'VRCX_ServerTotpSecret',
    'VRCX_ServerSessionSecret',
    'VRCX_ServerApiKeys'
];

/**
 * Keys only the server reads and writes: its secrets, the activity cache's
 * rule version, the seen-avatar backfill cursor and the temporary
 * auto-accept list (whose only way in is the `tempAutoAccept` target). A
 * client reads its own default for them and cannot write them.
 */
export const SERVER_ONLY_CONFIG_KEYS: readonly string[] = [
    ...SERVER_SECRET_CONFIG_KEYS,
    'VRCXHeadless_ActivitySessionRules',
    'seen_avatars_backfill_cursor',
    'VRCXHeadless_TempAutoAccept'
];

const SERVER_ONLY = new Set(SERVER_ONLY_CONFIG_KEYS.map(normalizeConfigKey));

export function isServerOnlyKey(key: unknown): boolean {
    return SERVER_ONLY.has(normalizeConfigKey(key));
}

export const DATABASE_VERSION_KEY = 'VRCX_databaseVersion';
export const PRIMARY_PASSWORD_KEY = 'enablePrimaryPassword';

/**
 * Keys a client writes in the ordinary course of upstream's code but must not
 * change: the schema version (written after a client-side migration, which the
 * server refuses) and the primary-password flag (the server cannot prompt for
 * one, so it reads as off). Upstream writes the flag without awaiting it, so
 * an error reply would surface as an unhandled rejection: the write is
 * answered ok and dropped instead.
 */
const IGNORED_WRITE_KEYS = new Set([DATABASE_VERSION_KEY, PRIMARY_PASSWORD_KEY].map(normalizeConfigKey));

/**
 * Keys only the server writes, matched by lowercased prefix: the friend-log
 * set-up marker, the friend-order marker, the friend-number counter and the
 * saved group list the `groupChange` rows are derived against. A client that
 * signed in first could otherwise mark set-up done that the server never did,
 * or move a baseline; a stale client's own increment of the counter could give
 * two friends the same number.
 * Clients still read them; their writes are answered ok and dropped.
 */
export const SERVER_WRITTEN_CONFIG_PREFIXES: readonly string[] = [
    'friendloginit_',
    'vrcx_laststoretime_',
    'vrcx_currentusergroups_',
    'vrcx_friendnumber_'
];

/**
 * The game state a desktop's session writes, which the server now writes from
 * the desktop's device channel, stamped with the desktop's own times: the
 * last session's length and end, and whether the game ran without VR. The
 * desktop's upstream flow still writes them at its own clock a moment apart;
 * those writes are answered ok and dropped, so the stored values are the
 * server's.
 */
export const SERVER_WRITTEN_GAME_STATE_KEYS: readonly string[] = [
    'isGameNoVR',
    'VRCX_lastGameSessionMs',
    'VRCX_lastGameOfflineAt'
];

const SERVER_WRITTEN_GAME_STATE = new Set(SERVER_WRITTEN_GAME_STATE_KEYS.map(normalizeConfigKey));

export function isServerWrittenKey(key: unknown): boolean {
    const normalized = normalizeConfigKey(key);
    return (
        SERVER_WRITTEN_GAME_STATE.has(normalized) ||
        SERVER_WRITTEN_CONFIG_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    );
}

export const SAVED_CREDENTIALS_KEY = 'savedCredentials';
const SAVED_CREDENTIALS = normalizeConfigKey(SAVED_CREDENTIALS_KEY);

export function isSavedCredentialsKey(key: unknown): boolean {
    return normalizeConfigKey(key) === SAVED_CREDENTIALS;
}

/**
 * Whether `enablePrimaryPassword` is stored on: the saved passwords are then
 * ciphertext the server cannot decrypt, so it does not use them.
 */
export async function isPrimaryPasswordStored(configRepository: Record<string, any>): Promise<boolean> {
    return (await configRepository.getBool(PRIMARY_PASSWORD_KEY, false)) === true;
}

/**
 * At start-up: a database with the primary password on (set in upstream's
 * desktop app) reads as off to clients, and its saved passwords are not used.
 */
export async function warnPrimaryPasswordStored(configRepository: Record<string, any>): Promise<void> {
    if (await isPrimaryPasswordStored(configRepository)) {
        log.warn(
            'enablePrimaryPassword is on in this database. Clients see it as off; the encrypted saved passwords are kept but not used (a saved login fails with a message that keeps it), and the server does not log in unattended. To use saved logins, turn the primary password off in the desktop app (local mode) before moving the database to the server.'
        );
    }
}

/**
 * The stored saved logins, redacted, read through `method` as upstream's
 * getter would read them: the getter runs on a view of the repository whose
 * `getString` returns the redacted copy.
 */
async function readSavedCredentialsForClient(
    configRepository: Record<string, any>,
    method: string,
    key: unknown,
    defaultValue: unknown
): Promise<unknown> {
    const raw = await configRepository.getString(key, null);
    const redacted = typeof raw === 'string' ? redactSavedCredentials(raw) : null;
    const view = Object.create(configRepository, {
        getString: { value: async (_key: unknown, fallback: unknown = null) => redacted ?? fallback }
    });
    return view[method](key, defaultValue);
}

/**
 * The one way a client reads a config value.
 *
 * @param method A getter from {@link CONFIG_GETTERS}
 */
export async function readConfigForClient(
    configRepository: Record<string, any>,
    method: string,
    key: unknown,
    defaultValue: unknown
): Promise<unknown> {
    const normalized = normalizeConfigKey(key);
    if (SERVER_ONLY.has(normalized)) {
        return defaultValue;
    }
    if (normalized === normalizeConfigKey(PRIMARY_PASSWORD_KEY)) {
        return false;
    }
    if (normalized === SAVED_CREDENTIALS) {
        return readSavedCredentialsForClient(configRepository, method, key, defaultValue);
    }
    return configRepository[method](key, defaultValue);
}

export type ConfigWriteDecision = 'refuse' | 'ignore' | 'allow';

/**
 * @param method A setter from {@link CONFIG_SETTERS}, or `remove`
 */
export function checkConfigWrite(method: string, key: unknown): ConfigWriteDecision {
    if (method !== 'remove' && !CONFIG_SETTERS.includes(method)) {
        return 'allow';
    }
    const normalized = normalizeConfigKey(key);
    if (SERVER_ONLY.has(normalized)) {
        return 'refuse';
    }
    if (normalized === normalizeConfigKey(REPO_CONFIG_KEY) && !isClientUpdateRepoAllowed()) {
        return 'refuse';
    }
    if (normalized === SAVED_CREDENTIALS && method !== 'setString') {
        // Upstream writes saved logins only with setString, which the server
        // merges into its copy; any other write could drop the passwords.
        return 'refuse';
    }
    return IGNORED_WRITE_KEYS.has(normalized) || isServerWrittenKey(key) ? 'ignore' : 'allow';
}

/** Property names a stored JSON value may not hold at any depth: assigned into a store, they could reach a prototype. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function prototypeKeyIn(value: unknown, depth = 0): string | null {
    if (value === null || typeof value !== 'object' || depth > 64) {
        return null;
    }
    for (const name of Object.keys(value)) {
        if (PROTOTYPE_KEYS.has(name)) {
            return name;
        }
        const nested = prototypeKeyIn((value as Record<string, unknown>)[name], depth + 1);
        if (nested !== null) {
            return nested;
        }
    }
    return null;
}

/** A string value as the JSON document it holds, or undefined when it holds none. */
function parsedJson(value: string): unknown {
    const text = value.trimStart();
    if (!text.startsWith('{') && !text.startsWith('[')) {
        return undefined;
    }
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

const NUMBER = /^\s*-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;

/**
 * Whether a stored string reads as `type`. Judged from the string, not the
 * setter: several numbers are written with `setString`, and
 * `setNotificationOpacity` writes a fraction with `setInt` to a key read with
 * `getFloat`.
 */
function storedHasType(stored: string, type: SettingsValueType): boolean {
    switch (type) {
        case 'boolean':
            return stored === 'true' || stored === 'false';
        // `getInt` takes the leading digits, so a fraction reads as an integer too.
        case 'integer':
        case 'number':
            return NUMBER.test(stored);
        case 'json':
            return parsedJson(stored) !== undefined;
        default:
            return true;
    }
}

/**
 * Why a client's config write may not store `value`, or null when it may: a
 * JSON value, as an object or as a string holding one, may not name
 * `__proto__`, `constructor` or `prototype` at any depth, and a settings key
 * must store a value of its row's type.
 *
 * @param method A setter from {@link CONFIG_SETTERS}, or `remove`
 */
export function checkConfigValue(method: string, key: unknown, value: unknown): string | null {
    if (method === 'remove') {
        return null;
    }
    const document = typeof value === 'string' ? parsedJson(value) : value;
    const found = prototypeKeyIn(document);
    if (found !== null) {
        return `Config value for ${String(key)} may not hold the property ${found}`;
    }
    const row = SETTINGS_KEYS_BY_KEY.get(normalizeConfigKey(key));
    const stored = row === undefined ? null : storedFormOf(method, value);
    if (row === undefined || stored === null) {
        return null;
    }
    if (!storedHasType(stored, row.type)) {
        return `Config value for ${row.key} must be ${row.type === 'integer' ? 'an' : 'a'} ${row.type}`;
    }
    if (row.shape !== undefined && !(row.type === 'string' && stored === '') && !hasShape(stored, row.shape)) {
        const keys = row.shape.kind === 'object' && row.shape.keys ? ` with ${row.shape.keys.join(' and ')}` : '';
        return `Config value for ${row.key} must be a JSON ${row.shape.kind}${keys}`;
    }
    return null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a stored JSON string is the array or object (with its keys) upstream uses it as. */
function hasShape(stored: string, shape: SettingsShape): boolean {
    const value = parsedJson(stored);
    if (shape.kind === 'array') {
        return Array.isArray(value);
    }
    return isObject(value) && (shape.keys ?? []).every((key) => isObject(value[key]));
}

/** The error a client gets for a refused write. */
export function configWriteRefusal(key: unknown): string {
    if (normalizeConfigKey(key) === normalizeConfigKey(REPO_CONFIG_KEY)) {
        return `Config key is read-only: ${REPO_CONFIG_KEY} (set VRCX_UPDATE_REPO on the server)`;
    }
    if (isSavedCredentialsKey(key)) {
        return `Config key ${SAVED_CREDENTIALS_KEY} is written only with setString`;
    }
    return `Config key is server-only: ${String(key)}`;
}

const warnedIgnoredKeys = new Set<string>();

/** Logs the first ignored write to each key, so a client retrying it does not flood the log. */
export function noteIgnoredConfigWrite(method: string, key: unknown): void {
    if (isServerWrittenKey(key)) {
        // Every client writes these in the ordinary course of upstream's sign-in.
        log.debug('Ignored a client write to a config key only the server writes', { key: String(key), method });
        return;
    }
    const normalized = normalizeConfigKey(key);
    if (warnedIgnoredKeys.has(normalized)) {
        return;
    }
    warnedIgnoredKeys.add(normalized);
    log.warn('Ignored a client write to a config key the server keeps', { key: String(key), method });
}

/** The `Execute` reply the server gives a client's pipeline token request. */
export const LOCAL_AUTH_REPLY = { Item1: 200, Item2: '{"ok":true,"token":"headless"}' };

/**
 * A URL path in the form a server would route it: percent-encoding decoded
 * once, dot segments resolved, case folded, repeated and trailing slashes
 * dropped. So `/api/1//AUTH/` and `/api/1/%61uth` compare equal to `/api/1/auth`.
 */
export function normalizeRoutePath(pathname: string): string {
    let decoded = pathname;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        // malformed escapes: compare the path as it came
    }
    const resolved = URL.parse(decoded.replace(/^\/*/, '/'), 'http://path.invalid')?.pathname ?? decoded;
    return (
        resolved
            .toLowerCase()
            .replace(/\/{2,}/g, '/')
            .replace(/\/+$/, '') || '/'
    );
}

/** VRChat's pipeline token route on its own API host. */
const VRCHAT_AUTH_PATH = '/api/1/auth';

/**
 * Whether `url` is VRChat's pipeline token route: `/api/1/auth` on any host,
 * or `/auth` under the server's own endpoint, as a custom endpoint can make
 * the client's differ. Compared after {@link normalizeRoutePath}, so a variant
 * spelling cannot slip past.
 *
 * @param endpointDomain The server's `AppDebug.endpointDomain`
 */
export function isAuthRoute(url: unknown, endpointDomain: string): boolean {
    const parsed = typeof url === 'string' ? URL.parse(url) : null;
    if (!parsed) {
        return false;
    }
    const path = normalizeRoutePath(parsed.pathname);
    if (path === VRCHAT_AUTH_PATH) {
        return true;
    }
    const own = URL.parse(endpointDomain);
    return !!own && parsed.origin === own.origin && path === normalizeRoutePath(`${own.pathname}/auth`);
}

/**
 * Whether an `Execute` is upstream's pipeline token request
 * (`src/services/websocket.js`), which the server answers itself: the token
 * would be the server's VRChat session, and clients only append it to the
 * address of their stand-in socket, which never uses it.
 *
 * @param endpointDomain The server's `AppDebug.endpointDomain`
 */
export function isLocalAuthRequest(options: unknown, endpointDomain: string): boolean {
    const { url, method } = (options ?? {}) as { url?: unknown; method?: unknown };
    return String(method ?? 'GET').toUpperCase() === 'GET' && isAuthRoute(url, endpointDomain);
}

/**
 * The refusal for a client request that reaches the token route by any other
 * way: a redirect, or a method other than `GET`.
 */
export const AUTH_ROUTE_REFUSAL =
    "Refused: VRChat's pipeline token route is answered by the server, not fetched for clients";

/** The refusal for a client request to anything but an `http` or `https` URL. */
export const SCHEME_REFUSAL = 'Refused: only http and https URLs may be fetched for a client';

/** What a client's `Execute` may ask of the server beyond sending the request. */
export type ExecutePolicy = {
    /** Why the request may not go to `url`, checked on every hop, or null when it may. */
    checkUrl(url: string): string | null;
    /**
     * The stored password, and its saved login's user id, for a login that
     * carries the saved-password placeholder, or null when the server has none
     * for that account there.
     */
    substitutePassword(username: string, origin: string): Promise<{ password: string; userId: string | null } | null>;
};

/** The policy `dispatchRpc` gives a client's `Execute`. The server's own calls run without one. */
export function buildExecutePolicy(
    configRepository: Record<string, any>,
    { endpointDomain }: { endpointDomain: string }
): ExecutePolicy {
    return {
        checkUrl(url) {
            const parsed = URL.parse(url);
            if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
                return SCHEME_REFUSAL;
            }
            return isAuthRoute(url, endpointDomain) ? AUTH_ROUTE_REFUSAL : null;
        },
        async substitutePassword(username, origin) {
            if (await isPrimaryPasswordStored(configRepository)) {
                return null;
            }
            const stored = await configRepository.getString(SAVED_CREDENTIALS_KEY, null);
            return findStoredLogin(stored, username, origin);
        }
    };
}
