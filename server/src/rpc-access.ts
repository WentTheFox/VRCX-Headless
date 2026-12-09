/**
 * What a client may ask of `/api/rpc` (`server/src/rpc.ts`), as plain data
 * and small pure checks. The server's own in-process callers use the same
 * objects directly and are not restricted; only calls arriving over RPC are.
 *
 * - Methods: every target has an allow-list, and a method not on it gets the same `Unknown RPC method` error as a
 *   misspelt one. The `db` target keeps the rules of `rpc-db-policy.ts`, which refuse what only the server runs.
 * - Config keys are compared lowercased, as `configRepository` stores them, so a case variant cannot slip past. A
 *   server-only key reads as the caller's default and cannot be written. A read-only key reads as stored (or as its
 *   override) and a write to it is ignored or refused.
 * - Every config value a client reads, over a getter or in a settings-change frame, comes through
 *   {@link readConfigForClient} or the same key rules, so a secret has one place to be kept back.
 */
import { log } from './log.ts';
import { isClientUpdateRepoAllowed, REPO_CONFIG_KEY } from './update-release.ts';

export const WEBAPI_METHODS: readonly string[] = ['Execute'];

const CONFIG_TYPES = ['String', 'Bool', 'Int', 'Float', 'Object', 'Array'];
export const CONFIG_GETTERS: readonly string[] = CONFIG_TYPES.map((type) => `get${type}`);
export const CONFIG_SETTERS: readonly string[] = CONFIG_TYPES.map((type) => `set${type}`);
export const CONFIG_METHODS: readonly string[] = ['init', 'remove', ...CONFIG_GETTERS, ...CONFIG_SETTERS];

export const UPDATE_METHODS: readonly string[] = ['getUpdateInfo'];
export const USERCACHE_METHODS: readonly string[] = ['get'];
export const ENTITYCACHE_METHODS: readonly string[] = ['get', 'getFresh'];
export const APIKEYS_METHODS: readonly string[] = ['list', 'create', 'revoke'];

/** Per target, the methods a client may call; `db` is decided by `rpc-db-policy.ts` instead. */
const TARGET_METHODS: Record<string, ReadonlySet<string>> = {
    webapi: new Set(WEBAPI_METHODS),
    config: new Set(CONFIG_METHODS),
    update: new Set(UPDATE_METHODS),
    usercache: new Set(USERCACHE_METHODS),
    entitycache: new Set(ENTITYCACHE_METHODS),
    apikeys: new Set(APIKEYS_METHODS)
};

/**
 * Whether a client may call `method` on `target`. For `db`, every facade
 * method is a candidate (`Object.prototype` names never are), and
 * `rpc-db-policy.ts` then refuses the server-only ones with its own error.
 */
export function isMethodAllowed(target: string, method: string): boolean {
    if (target === 'db') {
        return !(method in Object.prototype);
    }
    return Object.hasOwn(TARGET_METHODS, target) && TARGET_METHODS[target].has(method);
}

/** The form `configRepository` stores a key in (`src/services/config.js`). */
export function normalizeConfigKey(key: unknown): string {
    return String(key).toLowerCase();
}

/**
 * The server's own secrets. A database import carries these over from the
 * database it replaces (`db-import.ts`).
 */
export const SERVER_SECRET_CONFIG_KEYS: readonly string[] = [
    'VRCX_ServerTotpSecret',
    'VRCX_ServerSessionSecret',
    'VRCX_ServerApiKeys'
];

/**
 * Keys only the server reads and writes: its secrets, the activity cache's
 * rule version and the seen-avatar backfill cursor. A client reads its own
 * default for them and cannot write them.
 */
export const SERVER_ONLY_CONFIG_KEYS: readonly string[] = [
    ...SERVER_SECRET_CONFIG_KEYS,
    'VRCXHeadless_ActivitySessionRules',
    'seen_avatars_backfill_cursor'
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
    return IGNORED_WRITE_KEYS.has(normalized) ? 'ignore' : 'allow';
}

/** The error a client gets for a refused write. */
export function configWriteRefusal(key: unknown): string {
    if (normalizeConfigKey(key) === normalizeConfigKey(REPO_CONFIG_KEY)) {
        return `Config key is read-only: ${REPO_CONFIG_KEY} (set VRCX_UPDATE_REPO on the server)`;
    }
    return `Config key is server-only: ${String(key)}`;
}

const warnedIgnoredKeys = new Set<string>();

/** Logs the first ignored write to each key, so a client retrying it does not flood the log. */
export function noteIgnoredConfigWrite(method: string, key: unknown): void {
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
 * would be the server's VRChat session, and clients only append it to
 * `/api/stream/?auth=`, which the server ignores.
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
};

/** The policy `dispatchRpc` gives a client's `Execute`. The server's own calls run without one. */
export function buildExecutePolicy({ endpointDomain }: { endpointDomain: string }): ExecutePolicy {
    return {
        checkUrl(url) {
            const parsed = URL.parse(url);
            if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
                return SCHEME_REFUSAL;
            }
            return isAuthRoute(url, endpointDomain) ? AUTH_ROUTE_REFUSAL : null;
        }
    };
}
