/**
 * The shapes of `/api/rpc`: a request, its reply, and the request-status call
 * a client makes when it lost a reply. The method lists come from
 * `access.ts`, which the server enforces too.
 */
import { z } from 'zod/v4';

import {
    APIKEYS_METHODS,
    CONFIG_METHODS,
    ENTITYCACHE_METHODS,
    REQUEST_METHODS,
    TEMP_AUTO_ACCEPT_METHODS,
    UPDATE_METHODS,
    USERCACHE_METHODS,
    WEBAPI_METHODS
} from './access.ts';

/** The `X-Vrcx-Request` header: a random UUID per user action, kept across retries. */
export const RequestId = z.uuid();

const args = z.array(z.unknown()).max(32);

function call<T extends string, M extends readonly [string, ...string[]]>(target: T, methods: M) {
    return z.object({ target: z.literal(target), method: z.enum(methods), args });
}

export const RpcRequest = z.discriminatedUnion('target', [
    // Any facade method name: the server refuses the ones only it may run.
    z.object({ target: z.literal('db'), method: z.string().min(1), args }),
    // base: the version a whole-value setting was read at.
    call('config', CONFIG_METHODS).extend({ base: z.number().int().nonnegative().optional() }),
    call('webapi', WEBAPI_METHODS),
    call('update', UPDATE_METHODS),
    call('usercache', USERCACHE_METHODS),
    call('entitycache', ENTITYCACHE_METHODS),
    // Only with VRCX_API_ENABLED.
    call('apikeys', APIKEYS_METHODS),
    call('tempAutoAccept', TEMP_AUTO_ACCEPT_METHODS),
    call('request', REQUEST_METHODS)
]);

/** Why a reply failed, when the caller should treat it other than as a plain error. None is retried. */
export const RpcReplyCode = z.enum([
    // A request to VRChat, or a write outside one transaction, was pending when the server stopped.
    'unknownOutcome',
    // Done; the reply was marked do-not-store and cannot be shown again.
    'doneNoBody',
    // Done; the reply was over 64 KiB and is no longer in memory.
    'bodyUnavailable',
    // This id was used for a different call, or was declared not saved.
    'idMismatch',
    // The server is booting or shutting down; nothing ran (HTTP 503).
    'notStarted',
    // A whole-value setting written from an older version.
    'staleBase'
]);

export const RpcReply = z.union([
    z.object({ ok: z.literal(true), result: z.unknown().optional() }),
    z.object({
        ok: z.literal(false),
        error: z.string(),
        code: RpcReplyCode.optional(),
        // The stored HTTP status, with doneNoBody and bodyUnavailable.
        status: z.number().int().optional(),
        // With staleBase.
        current: z.object({ value: z.unknown(), version: z.number().int().nonnegative() }).optional()
    })
]);

/**
 * `request.status`'s arguments: the id, and how long the client has held the
 * request, in milliseconds since its first attempt by its own clock.
 */
export const RequestStatusArgs = z.tuple([RequestId, z.number().int().nonnegative()]);

export const RequestStatusReply = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('done'),
        ok: z.boolean(),
        status: z.number().int().optional(),
        error: z.string().optional()
    }),
    z.object({ state: z.literal('running') }),
    // Pending with no run in progress: a request to VRChat or a write outside one transaction.
    z.object({ state: z.literal('interrupted') }),
    // No record, and held too briefly for one to have been pruned; the id is now refused if it arrives later.
    z.object({ state: z.literal('none') }),
    // No record, but held long enough that it may have been pruned; outcome unknown, and the id is now refused.
    z.object({ state: z.literal('expired') })
]);

export type RequestIdType = z.infer<typeof RequestId>;
export type RpcRequestType = z.infer<typeof RpcRequest>;
export type RpcReplyCodeType = z.infer<typeof RpcReplyCode>;
export type RpcReplyType = z.infer<typeof RpcReply>;
export type RequestStatusArgsType = z.infer<typeof RequestStatusArgs>;
export type RequestStatusReplyType = z.infer<typeof RequestStatusReply>;
