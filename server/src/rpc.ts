/**
 * The generic `/api/rpc` dispatcher. Upstream's `database` facade
 * (`src/services/database/index.js`) and `configRepository`
 * (`src/services/config.js`) are flat method bags, which is what makes one
 * generic dispatcher possible instead of per-method wiring. Beside them sit
 * `webapi` (the server's `globalThis.WebApi`, so clients reach VRChat with the
 * server's cookie jar and never talk to `api.vrchat.cloud` themselves),
 * `update` (the server-driven desktop updater), the user and entity caches,
 * `apikeys` when the external API is enabled, `tempAutoAccept` (the list
 * the server answers invite requests from), and `request`, which tells a
 * client that lost a reply what became of its request
 * (`http/rpc-reliability.ts`, which also wraps this dispatcher).
 *
 * The authenticated session (`server/src/http-auth.ts`) decides who may call
 * at all. What a caller may then ask is decided here, for RPC calls only; the
 * server's own code calls the same objects directly:
 *
 * - Every target has a method allow-list (`server/src/rpc-access.ts`). Anything else, `Object.prototype` names included,
 *   gets `Unknown RPC method`, as a misspelt name does. `webapi` offers `Execute` only: the client shims answer the
 *   cookie methods themselves.
 * - `webapi.Execute` of upstream's pipeline token request (`GET <endpoint>/auth`) is answered here and never forwarded,
 *   and a request that reaches that route any other way (a redirect, another method) is refused, so the server's VRChat
 *   session token does not reach clients. A login carrying the saved-password placeholder is completed with the stored
 *   password (`buildExecutePolicy`).
 * - Saved logins (`savedCredentials`) read redacted, and a client's `setString` is merged into the stored copy
 *   (`server/src/saved-credentials.ts`), so passwords never reach clients and the placeholder never replaces one.
 * - `config` reads go through one read function and writes through one check (`rpc-access.ts`): server-only keys read as
 *   the caller's default and cannot be written; the schema version and primary-password flag ignore writes; the update
 *   repository refuses them unless the operator allows client choice. `config.snapshot` (no arguments) answers every
 *   key a client may read, with its version, through the same read function (`http/config-snapshot.ts`).
 * - `db` accepts only the methods the database manifest lets a client call (`shared/protocol/db-manifest.ts`), applies
 *   its by-argument rules, clamps row limits, checks the arguments of the methods whose values reach SQL and runs
 *   `initUserTables` only for a user id the server confirms (`server/src/http/rpc-db-policy.ts`). The value sites
 *   themselves are bound parameters (`patches/security/parameterise-user-queries.patch`).
 *
 * Every reply is `{ ok, result }` or `{ ok: false, error }`, one error
 * contract, so a client-side RPC proxy only has to handle it once. Every call
 * runs in a database scope of its own. For `db` and `config` the reply waits
 * for every statement the call issued: a failed one, even one the method did
 * not await, makes the reply an error. A client's user write
 * (`db/user-writes.ts`) runs in one transaction of its own, so it is stored
 * whole or not at all.
 */
import { createApiKey, listApiKeys, revokeApiKey, SCOPES } from './api-keys.ts';
import { buildConfigSnapshot } from './http/config-snapshot.ts';
import { getFreshEntity, getStoredEntity } from './entity-cache.ts';
import { tempAutoAcceptTarget } from './features/temp-auto-accept.ts';
import { log } from './log.ts';
import {
    buildExecutePolicy,
    checkConfigValue,
    checkConfigWrite,
    normalizeConfigKey,
    CONFIG_GETTERS,
    configWriteRefusal,
    isLocalAuthRequest,
    isMethodAllowed,
    isSavedCredentialsKey,
    LOCAL_AUTH_REPLY,
    noteIgnoredConfigWrite,
    readConfigForClient
} from './rpc-access.ts';
import { decodeRpcValue } from '../../shared/protocol/codec.ts';
import { classifyDbCall, dbManifestEntry, emptyDbValue } from '../../shared/protocol/db-manifest.ts';
import { checkDbArguments, limitDbArguments, refuseDbMethod, resolveInitUserTables } from './http/rpc-db-policy.ts';
import { isSavedCredentialsJson, mergeSavedCredentials } from './saved-credentials.ts';
import { getUpdateInfo } from './update-release.ts';
import { getStoredUser } from './user-cache.ts';
import { REPO_CONFIG_KEY } from './update-release.ts';
import {
    checkBase,
    isConfigWrite,
    pendingSettingsApplies,
    StaleBaseError,
    type ConfigVersionReader
} from './db/config-versions.ts';
import { Gateway } from './db/gateway.ts';
import { runInScope, Scope, settled } from './db/scopes.ts';
import { isWrappedUserWrite } from './db/user-writes.ts';
import { noteFavouritesWrite } from './ingest/favourites-refresh.ts';
import { checkForWebBundleUpdate } from './web-bundle.ts';
import { asText } from '../../shared/protocol/text.ts';

export type DispatchOptions = {
    apiEnabled?: boolean;
    getCurrentUser?: () => any;
    /** Answers `request.status` from the request record (`http/rpc-reliability.ts`) */
    requestStatus?: (id: string, heldFor: number) => Promise<unknown>;
    /**
     * Adds the request's record to a wrapped user write's transaction, with
     * the reply it is about to get. Not called for any other call.
     */
    recordInTransaction?: (reply: { ok: true; result: any }) => Promise<void>;
    /**
     * The caller is a client up to 20261114.18: a config getter answers the value alone, and the write its update
     * button makes first is accepted and dropped where it would be refused.
     */
    oldClient?: boolean;
};

const targets: Record<string, (handle: import('./db/database.ts').DatabaseHandle, options: DispatchOptions) => any> = {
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
    // Persistent user cache (`user-cache.ts`): lets a client ask "does the
    // server already know this user?" before spending a VRChat API call.
    usercache: () => ({ get: getStoredUser }),
    // Persistent world/avatar cache (`entity-cache.ts`): `getFresh` backs the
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
            : null,
    // What became of an earlier request whose reply the client lost. Only
    // where requests are recorded.
    request: (_handle, options) =>
        options.requestStatus ? { status: (id, heldFor) => options.requestStatus(id, heldFor) } : null,
    // The temporary auto-accept list (`features/temp-auto-accept.ts`), once the server has loaded it.
    tempAutoAccept: () => tempAutoAcceptTarget()
};

/** How long a client's `initUserTables` waits for VRChat before skipping. */
const JAR_USER_TIMEOUT_MS = 10_000;

/**
 * The user the server's own cookie jar is signed in as, from VRChat, in
 * process: no RPC policy applies to this call. A VRChat that doesn't answer
 * within the timeout counts as no answer, so it can't hold the client's reply.
 */
async function fetchJarUserId(): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), JAR_USER_TIMEOUT_MS);
    });
    try {
        // Imported here so loading the dispatcher doesn't pull in upstream's
        // app config (and its `shared/utils` closure).
        const { AppDebug } = await import('../../vrcx-patched/src/services/appConfig.js');
        const response = await Promise.race([
            globalThis.WebApi?.Execute({
                url: `${AppDebug.endpointDomain}/auth/user`,
                method: 'GET'
            }),
            timeout
        ]);
        if (response?.Item1 !== 200) {
            return null;
        }
        const id = JSON.parse(response.Item2)?.id;
        return typeof id === 'string' ? id : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** A reply: `code` and `current` come with a refused whole-value write (`staleBase`). */
export type RpcDispatchReply = {
    ok: boolean;
    result?: any;
    error?: string;
    code?: 'staleBase';
    current?: { value: unknown; version: number };
};

/** Versions for a handle opened read-only, which has none: every key reads as version 0. */
function unversioned(configRepository: Record<string, any>): ConfigVersionReader {
    return {
        getVersion: async () => 0,
        readStored: async (key) => (await configRepository.getString?.(key, null)) ?? null
    };
}

function isUnchangedRepo(key: unknown, args: unknown): boolean {
    return normalizeConfigKey(key) === normalizeConfigKey(REPO_CONFIG_KEY) && Array.isArray(args) && args[1] === '';
}

export async function dispatchRpc(
    handle: import('./db/database.ts').DatabaseHandle,
    request: { target?: unknown; method?: unknown; args?: unknown },
    options: DispatchOptions = {}
): Promise<RpcDispatchReply> {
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
    if (target === 'config' && method === 'snapshot' && isMethodAllowed(target, method)) {
        if (args !== undefined && (!Array.isArray(args) || args.length > 0)) {
            return { ok: false, error: 'config.snapshot takes no arguments' };
        }
        return settle(() => buildConfigSnapshot(handle), { waitForStatements: true });
    }
    if (target === 'config' && method === 'init' && isMethodAllowed(target, method)) {
        // The server's config table is created when its database opens; a client's `init` after every sign-in has
        // nothing to create or check.
        if (args !== undefined && (!Array.isArray(args) || args.length > 0)) {
            return { ok: false, error: 'config.init takes no arguments' };
        }
        return { ok: true, result: null };
    }
    const fn = targetObject[method];
    // The allow-list first: `typeof fn === 'function'` alone would let
    // `constructor` through (`typeof Object === 'function'`).
    if (!isMethodAllowed(target, method) || typeof fn !== 'function') {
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
    // Undo the client's Map/Set/undefined tags (`shared/protocol/codec.ts`).
    const decodedArgs = Array.isArray(args) ? decodeRpcValue(args) : [];
    if (target === 'config') {
        const key = decodedArgs[0];
        let decision = checkConfigWrite(method, key);
        // An old client's "Check now" saves the repository field before it checks, and gives up if that is refused.
        // Only the empty value, which means this build's own repository.
        if (decision === 'refuse' && options.oldClient && method === 'setString' && isUnchangedRepo(key, args)) {
            decision = 'ignore';
        }
        if (decision === 'refuse') {
            return { ok: false, error: configWriteRefusal(key) };
        }
        const versions = handle.configVersions ?? unversioned(targetObject);
        if (decision === 'ignore') {
            noteIgnoredConfigWrite(method, key);
            return settle(async () => ({ version: await versions.getVersion(key) }), { waitForStatements: true });
        }
        if (CONFIG_GETTERS.includes(method)) {
            // The version beside the value, so the client has a base for any write it bases on what it read.
            // The version is read first: a write landing between the two reads then pairs a newer value
            // with an older version, whose next whole-value write is refused, never one that overwrites.
            if (options.oldClient) {
                return settle(() => readConfigForClient(targetObject, method, key, decodedArgs[1]), {
                    waitForStatements: true
                });
            }
            return settle(
                async () => {
                    const version = await versions.getVersion(key);
                    return { value: await readConfigForClient(targetObject, method, key, decodedArgs[1]), version };
                },
                { waitForStatements: true }
            );
        }
        if (isConfigWrite(method)) {
            // As sent: decoding builds new objects, on which a `__proto__` key is no longer an own property.
            const refusal = checkConfigValue(method, key, Array.isArray(args) ? args[1] : undefined);
            if (refusal) {
                return { ok: false, error: refusal };
            }
            if (method === 'setString' && isSavedCredentialsKey(key) && !isSavedCredentialsJson(decodedArgs[1])) {
                // Merging anything else would read as "no saved logins" and delete them all.
                return { ok: false, error: 'savedCredentials must be a JSON object' };
            }
            const write = async () => {
                await checkBase(versions, targetObject, method, decodedArgs, (request as { base?: unknown }).base);
                if (method === 'setString' && isSavedCredentialsKey(key)) {
                    const stored = await targetObject.getString(key, null);
                    await targetObject.setString(key, mergeSavedCredentials(stored, decodedArgs[1]));
                } else {
                    await fn.apply(targetObject, decodedArgs);
                }
                return { version: await versions.getVersion(key) };
            };
            // The reply waits for the server to apply the setting it stored.
            const applies: Promise<unknown>[] = [];
            const appliedAfter = async <T>(run: () => Promise<T>): Promise<T> => {
                const result = await pendingSettingsApplies.run(applies, run);
                await Promise.all(applies);
                return result;
            };
            if (handle.sql instanceof Gateway) {
                // The value, its version and the request's record are stored together or not at all.
                const gateway = handle.sql;
                const record = options.recordInTransaction;
                const beforeCommit =
                    record === undefined ? undefined : (result: unknown) => record({ ok: true, result });
                return settle((scope) => appliedAfter(() => gateway.runInTransaction(scope, write, { beforeCommit })), {
                    waitForStatements: true,
                    committed: true
                });
            }
            return settle(() => appliedAfter(write), { waitForStatements: true });
        }
    }
    if (target === 'webapi' && method === 'Execute') {
        // Imported here so loading the dispatcher doesn't pull in upstream's
        // app config (and its `shared/utils` closure).
        const { AppDebug } = await import('../../vrcx-patched/src/services/appConfig.js');
        if (isLocalAuthRequest(decodedArgs[0], AppDebug.endpointDomain)) {
            return { ok: true, result: LOCAL_AUTH_REPLY };
        }
        return settle(() =>
            fn.call(
                targetObject,
                decodedArgs[0],
                buildExecutePolicy(handle.configRepository, { endpointDomain: AppDebug.endpointDomain })
            )
        );
    }
    if (target === 'db') {
        const refusal = checkDbArguments(method, decodedArgs);
        if (refusal) {
            return { ok: false, error: refusal };
        }
        if (dbManifestEntry(method)?.check === 'initUserTables') {
            const decision = await resolveInitUserTables(decodedArgs[0], {
                getCurrentUserId: () => options.getCurrentUser?.()?.id,
                fetchJarUserId
            });
            if (decision === 'skip') {
                // A client calls this after every login (`stores/auth.js`);
                // an id the server didn't confirm changes nothing but must not
                // fail that login.
                log.warn('Skipped a client initUserTables for a user id the server did not confirm', {
                    userId: typeof decodedArgs[0] === 'string' ? decodedArgs[0].slice(0, 64) : typeof decodedArgs[0]
                });
                return { ok: true, result: null };
            }
        }
        const decision = classifyDbCall(method, decodedArgs);
        if (decision === 'refuse') {
            return { ok: false, error: `database.${method}: a client may not make this call` };
        }
        if (decision === 'drop') {
            // The server derives this row itself; the caller gets what an empty write returns.
            const empty = emptyDbValue(method);
            return { ok: true, result: empty === undefined ? null : empty };
        }
    }
    const callArgs = target === 'db' ? limitDbArguments(method, decodedArgs) : decodedArgs;
    const call = () => fn.apply(targetObject, callArgs);
    const waitForStatements = target === 'db' || target === 'config' || target === 'tempAutoAccept';
    if (target === 'db' && isWrappedUserWrite(method) && handle.sql instanceof Gateway) {
        // Stored together or not at all. Only the writer worker's gateway can
        // keep other callers out of the transaction; a direct connection
        // (tests, short commands) runs the call as it is.
        const gateway = handle.sql;
        const record = options.recordInTransaction;
        const beforeCommit =
            record === undefined
                ? undefined
                : (result: unknown) => record({ ok: true, result: result === undefined ? null : result });
        return afterDbWrite(
            method,
            await settle((scope) => gateway.runInTransaction(scope, call, { beforeCommit }), {
                waitForStatements,
                committed: true
            })
        );
    }
    const reply = await settle(call, { waitForStatements });
    return target === 'db' ? afterDbWrite(method, reply) : reply;
}

/** What the server does after a client's database call has stored what it wrote. */
function afterDbWrite<T extends { ok: boolean }>(method: string, reply: T): T {
    if (reply.ok) {
        noteFavouritesWrite(method);
    }
    return reply;
}

/**
 * Runs a call in a scope of its own, in the interactive lane, and shapes its
 * outcome as a reply. With `waitForStatements` (the `db` and `config`
 * targets, whose methods are database writes and reads), the reply waits for
 * every statement the call issued: many facade methods do not await theirs,
 * and a failed one still makes the reply an error, with the driver's text,
 * instead of "ok". With `committed` (a wrapped user write, whose transaction
 * has committed by the time the call resolves) the reply is the committed
 * one, which the request record also holds. The other targets' statements are side effects (a cache
 * record, a cookie save) that must not change or delay their answer.
 */
async function settle(
    run: (scope: Scope) => unknown,
    { waitForStatements = false, committed = false }: { waitForStatements?: boolean; committed?: boolean } = {}
): Promise<RpcDispatchReply> {
    const scope = new Scope('interactive');
    let reply: RpcDispatchReply;
    try {
        const result = await runInScope(scope, () => run(scope));
        reply = { ok: true, result: result === undefined ? null : result };
    } catch (err) {
        reply =
            err instanceof StaleBaseError
                ? { ok: false, error: errorText(err), code: err.code, current: err.current }
                : { ok: false, error: errorText(err) };
    } finally {
        // What the call leaves running from here on is not part of it.
        scope.closed = true;
    }
    if (!waitForStatements) {
        return reply;
    }
    const failed = await settled(scope);
    if (reply.ok && failed !== null) {
        if (committed) {
            // The call's transaction has committed, with its request record saying ok: a statement the method
            // left running past its COMMIT was not part of it, and the reply stays what was stored.
            log.warn('A statement a stored write left running failed after it committed', {
                message: errorText(failed)
            });
            return reply;
        }
        return { ok: false, error: errorText(failed) };
    }
    return reply;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : asText(err);
}
