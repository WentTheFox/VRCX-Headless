/**
 * `/api/rpc` with request ids: a client that lost a reply sends the same
 * request again with the same `X-Vrcx-Request`, and is answered without the
 * call running twice.
 *
 * - A repeat while the first run is still going waits for it, reads too, so a retry never starts a slow query twice.
 * - A user write the gateway wraps, and a config write, store their record in their own transaction: after a crash both
 *   exist or neither does.
 * - Any other write, and a request to VRChat that is not a `GET`, is recorded `pending` before it runs and `done` after.
 *   A repeat that finds `pending` with nothing running means the server stopped in the middle: the outcome is unknown,
 *   and it is not run again.
 * - Reads and `GET`s to VRChat are not recorded.
 * - A request with no id (the desktop app's reachability check, scripts) runs unrecorded, as before.
 * - One id names one call: a repeat whose target, method or arguments differ is refused.
 * - A request that arrives while `request.status` is deciding about its id waits for the answer, so an id is never both
 *   refused and run.
 */
import { createHash } from 'node:crypto';
import { clearInterval, setInterval } from 'node:timers';

import { CONFIG_READS } from '../../../shared/protocol/access.ts';
import { rpcReplacer } from '../../../shared/protocol/codec.ts';
import {
    RequestId,
    RequestStatusArgs,
    type RequestStatusReplyType,
    type RpcReplyCodeType
} from '../../../shared/protocol/rpc.ts';
import { isConfigWrite } from '../db/config-versions.ts';
import type { DatabaseHandle } from '../db/database.ts';
import { Gateway } from '../db/gateway.ts';
import {
    createRpcRequestTable,
    lookup,
    prune,
    RECORD_TRUSTED_FOR_MS,
    recordDone,
    recordFailed,
    recordInTransaction,
    recordPending,
    recordRefused,
    type RpcRequestRow,
    type StoredReply
} from '../db/rpc-request.ts';
import { isDbRead, isWrappedUserWrite } from '../db/user-writes.ts';
import { log } from '../log.ts';
import { isDoNotStore } from '../rpc-access.ts';
import { dispatchRpc, type DispatchOptions } from '../rpc.ts';
import { asText } from '../../../shared/protocol/text.ts';

/** A reply body larger than this is kept in memory only, for {@link LARGE_REPLY_KEPT_MS}. */
export const LARGE_REPLY_BYTES = 64 * 1024;
export const LARGE_REPLY_KEPT_MS = 60_000;
/** The most memory every kept large reply together may use; the oldest go first. */
export const LARGE_REPLIES_MAX_BYTES = 32 * 1024 * 1024;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

type Reply = {
    ok: boolean;
    result?: any;
    error?: string;
    code?: RpcReplyCodeType;
    status?: number;
    current?: { value: unknown; version: number };
};

/** What `/api/rpc` sends: the HTTP status, the body, and whether this request ran the call itself. */
export type RpcHttpReply = { httpStatus: number; body: Reply; ran: boolean };

/** How a call is recorded: not at all, in its write's own transaction, or `pending` then `done`. */
export type RecordKind = 'none' | 'transaction' | 'twoStep';

type Request = { target?: unknown; method?: unknown; args?: unknown };

export function recordKind(handle: DatabaseHandle, request: Request): RecordKind {
    const { target, method } = request;
    const args = Array.isArray(request.args) ? request.args : [];
    if (typeof target !== 'string' || typeof method !== 'string') {
        return 'none';
    }
    switch (target) {
        case 'db':
            if (isDbRead(method)) {
                return 'none';
            }
            return isWrappedUserWrite(method) && handle.sql instanceof Gateway ? 'transaction' : 'twoStep';
        case 'config':
            if (CONFIG_READS.includes(method)) {
                return 'none';
            }
            // A write shares its transaction with its version and its record.
            return isConfigWrite(method) && handle.sql instanceof Gateway ? 'transaction' : 'twoStep';
        case 'webapi': {
            const verb = (args[0] as { method?: unknown } | undefined)?.method;
            return typeof verb === 'string' && verb.toUpperCase() !== 'GET' ? 'twoStep' : 'none';
        }
        case 'apikeys':
            return method === 'list' ? 'none' : 'twoStep';
        case 'tempAutoAccept':
            // A repeated switch or list must not undo a change another device made since.
            return method === 'get' ? 'none' : 'twoStep';
        default:
            return 'none';
    }
}

/** SHA-256 of the target, method and arguments as the client encoded them. */
export function requestDigest(request: Request): string {
    return createHash('sha256')
        .update(JSON.stringify([request.target ?? null, request.method ?? null, request.args ?? null]))
        .digest('hex');
}

function coded(code: RpcReplyCodeType, error: string, status?: number | null): Reply {
    return status === null || status === undefined ? { ok: false, error, code } : { ok: false, error, code, status };
}

const ID_MISMATCH = coded(
    'idMismatch',
    'This request id was used for a different call, or was already declared not saved'
);

export class RpcReliability {
    readonly #handle: DatabaseHandle;
    readonly #dispatch: typeof dispatchRpc;
    readonly #now: () => number;
    /** Runs in progress, by request id. */
    readonly #inFlight = new Map<string, { digest: string; promise: Promise<Reply> }>();
    /** Every `handle()` call not yet answered, for health. */
    #handling = 0;
    /** `request.status` questions being answered, by request id; a request with that id waits for the answer. */
    readonly #statusChecks = new Map<string, Promise<void>>();
    /** Replies too large for the record, by request id, oldest first. */
    readonly #large = new Map<string, { body: Reply; bytes: number; expiresAt: number }>();
    #largeBytes = 0;
    readonly #largeMaxBytes: number;
    readonly #largeSweepMs: number;
    #pruneTimer: ReturnType<typeof setInterval> | null = null;
    #largeTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        handle: DatabaseHandle,
        {
            dispatch = dispatchRpc,
            now = Date.now,
            largeMaxBytes = LARGE_REPLIES_MAX_BYTES,
            largeSweepMs = LARGE_REPLY_KEPT_MS
        }: {
            dispatch?: typeof dispatchRpc;
            now?: () => number;
            largeMaxBytes?: number;
            /** How often expired large replies are dropped. */
            largeSweepMs?: number;
        } = {}
    ) {
        this.#handle = handle;
        this.#dispatch = dispatch;
        this.#now = now;
        this.#largeMaxBytes = largeMaxBytes;
        this.#largeSweepMs = largeSweepMs;
    }

    get #sql() {
        return this.#handle.sql;
    }

    /** Creates the table and prunes it, now and every hour. */
    async start(): Promise<void> {
        await createRpcRequestTable(this.#sql);
        await this.#prune();
        this.#pruneTimer ??= setInterval(() => void this.#prune(), PRUNE_INTERVAL_MS);
        this.#pruneTimer.unref();
        // Far more often than the hourly prune: a large reply is kept a minute, and holds memory, not disk.
        this.#largeTimer ??= setInterval(() => this.#sweepLarge(this.#now()), this.#largeSweepMs);
        this.#largeTimer.unref();
    }

    /** The memory kept large replies use, in bytes, as counted against {@link LARGE_REPLIES_MAX_BYTES}. */
    get largeReplyBytes(): number {
        return this.#largeBytes;
    }

    /** Requests being answered now, with or without a request id; a repeat waiting on its first run counts too. */
    get inFlight(): number {
        return this.#handling;
    }

    stop() {
        if (this.#pruneTimer !== null) {
            clearInterval(this.#pruneTimer);
            this.#pruneTimer = null;
        }
        if (this.#largeTimer !== null) {
            clearInterval(this.#largeTimer);
            this.#largeTimer = null;
        }
    }

    async #prune() {
        try {
            await prune(this.#sql, this.#now());
        } catch (err) {
            log.warn('Could not prune the request record', { message: errorText(err) });
        }
    }

    #sweepLarge(now: number) {
        for (const [id, kept] of this.#large) {
            if (kept.expiresAt <= now) {
                this.#dropLarge(id);
            }
        }
    }

    #dropLarge(id: string) {
        const kept = this.#large.get(id);
        if (kept !== undefined) {
            this.#large.delete(id);
            this.#largeBytes -= kept.bytes;
        }
    }

    /** Keeps a large reply, dropping the oldest to stay under the cap; one over the cap alone is not kept. */
    #keepLarge(id: string, body: Reply, bytes: number) {
        const now = this.#now();
        this.#sweepLarge(now);
        if (bytes > this.#largeMaxBytes) {
            return;
        }
        for (const oldest of this.#large.keys()) {
            if (this.#largeBytes + bytes <= this.#largeMaxBytes) {
                break;
            }
            this.#dropLarge(oldest);
        }
        this.#large.set(id, { body, bytes, expiresAt: now + LARGE_REPLY_KEPT_MS });
        this.#largeBytes += bytes;
    }

    /**
     * Answers one `/api/rpc` request.
     *
     * @param header The `X-Vrcx-Request` header as Node gives it
     */
    async handle(request: Request, header: string | string[] | undefined, options: DispatchOptions = {}) {
        this.#handling += 1;
        try {
            return await this.#handleOne(request, header, options);
        } finally {
            this.#handling -= 1;
        }
    }

    async #handleOne(request: Request, header: string | string[] | undefined, options: DispatchOptions) {
        request ??= {};
        const dispatchOptions: DispatchOptions = {
            ...options,
            requestStatus: (id, heldFor) => this.status(id, heldFor)
        };
        if (request.target === 'request' && request.method === 'status') {
            const parsed = RequestStatusArgs.safeParse(request.args);
            if (!parsed.success) {
                return reply(400, { ok: false, error: 'request.status takes a request id and a duration in ms' });
            }
        }
        const id = Array.isArray(header) ? header[0] : header;
        if (id === undefined) {
            return reply(200, await this.#dispatch(this.#handle, request, dispatchOptions), true);
        }
        if (!RequestId.safeParse(id).success) {
            return reply(400, { ok: false, error: 'X-Vrcx-Request must be a UUID' });
        }
        const digest = requestDigest(request);
        // A status question about this id decides first, so it never refuses an id this request then runs.
        for (let check = this.#statusChecks.get(id); check !== undefined; check = this.#statusChecks.get(id)) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one question at a time; another may follow it
            await check;
        }
        // From here to `#inFlight.set`, nothing awaits: a status question sees this run.
        const running = this.#inFlight.get(id);
        if (running !== undefined) {
            return running.digest === digest ? reply(200, await running.promise) : reply(200, ID_MISMATCH);
        }
        let ran = false;
        const promise = this.#run(id, digest, request, dispatchOptions, () => {
            ran = true;
        });
        this.#inFlight.set(id, { digest, promise });
        try {
            return reply(200, await promise, ran);
        } finally {
            this.#inFlight.delete(id);
        }
    }

    async #run(
        id: string,
        digest: string,
        request: Request,
        options: DispatchOptions,
        markRan: () => void
    ): Promise<Reply> {
        const kind = recordKind(this.#handle, request);
        if (kind === 'none') {
            markRan();
            return this.#dispatch(this.#handle, request, options);
        }
        const row = await lookup(this.#sql, id);
        if (row !== null) {
            return this.#replay(row, digest);
        }
        markRan();
        const endpointDomain = await endpointDomainFor(request);
        if (kind === 'twoStep') {
            await recordPending(this.#sql, id, digest, this.#now());
            const result = await this.#dispatch(this.#handle, request, options);
            try {
                const changed = await recordDone(this.#sql, id, this.#toStored(id, request, result, endpointDomain));
                if (changed === 0) {
                    log.warn(
                        'A finished request had no pending record to complete; a repeat will be told its outcome is unknown or refused'
                    );
                }
            } catch (err) {
                // The row stays pending: a repeat is told the outcome is unknown, never run again.
                log.warn('Could not record a finished request', { message: errorText(err) });
            }
            return result;
        }
        let recorded = false;
        const result = await this.#dispatch(this.#handle, request, {
            ...options,
            recordInTransaction: async (inTransaction) => {
                await recordInTransaction(
                    this.#sql,
                    id,
                    digest,
                    this.#toStored(id, request, inTransaction, endpointDomain),
                    this.#now()
                );
                recorded = true;
            }
        });
        if (!result.ok || !recorded) {
            // The transaction rolled back, or the call never reached one (refused before it ran):
            // what it stored is nothing, and the record says how it failed.
            try {
                const existing = await lookup(this.#sql, id);
                if (existing !== null) {
                    // The id had a row already, so the write's own record failed and rolled it back.
                    return this.#replay(existing, digest);
                }
                const stored = this.#toStored(id, request, result, endpointDomain);
                await recordFailed(this.#sql, id, digest, stored, this.#now());
            } catch (err) {
                log.warn('Could not record a finished request', { message: errorText(err) });
            }
        }
        return result;
    }

    /** A repeat of a request the record already holds. */
    #replay(row: RpcRequestRow, digest: string): Reply {
        if (row.state === 'refused' || row.digest !== digest) {
            return ID_MISMATCH;
        }
        if (row.state === 'pending') {
            return coded('unknownOutcome', 'The server stopped while this request ran; its outcome is unknown');
        }
        if (row.reply !== null) {
            return JSON.parse(row.reply);
        }
        if (row.noBody === 'large') {
            const kept = this.#large.get(row.id);
            if (kept !== undefined && kept.expiresAt > this.#now()) {
                return kept.body;
            }
            return coded('bodyUnavailable', 'This request was done; its reply is no longer available', row.status);
        }
        return coded('doneNoBody', 'This request was done; its reply cannot be shown again', row.status);
    }

    /** What is stored of a reply; a large body is kept in memory instead. */
    #toStored(id: string, request: Request, body: Reply, endpointDomain: string): StoredReply {
        let status = 200;
        let ok = body.ok;
        if (request.target === 'webapi' && body.ok && typeof body.result?.Item1 === 'number') {
            // VRChat's answer, not the server's: a refused change is not saved.
            status = body.result.Item1;
            ok = status >= 200 && status < 300;
        }
        const args = Array.isArray(request.args) ? request.args : [];
        if (body.ok && isDoNotStore(request.target as string, request.method as string, args, endpointDomain)) {
            return { status, ok, reply: null, noBody: 'doNotStore' };
        }
        const text = JSON.stringify(body, rpcReplacer);
        const bytes = Buffer.byteLength(text);
        if (bytes > LARGE_REPLY_BYTES) {
            this.#keepLarge(id, JSON.parse(text), bytes);
            return { status, ok, reply: null, noBody: 'large' };
        }
        return { status, ok, reply: text, noBody: null };
    }

    /**
     * `request.status`: what became of a request whose reply the client lost.
     * With no record, the id is refused from now on, so a copy still in
     * transit cannot run after the client was told it was not saved.
     *
     * @param heldFor How long the client has held the id, in ms
     */
    async status(id: string, heldFor: number): Promise<RequestStatusReplyType> {
        if (this.#inFlight.has(id)) {
            return { state: 'running' };
        }
        // Set before the first await: a request with this id that arrives now waits for the answer.
        const answer = this.#statusOf(id, heldFor);
        const check = answer.then(
            () => undefined,
            () => undefined
        );
        this.#statusChecks.set(id, check);
        try {
            return await answer;
        } finally {
            if (this.#statusChecks.get(id) === check) {
                this.#statusChecks.delete(id);
            }
        }
    }

    async #statusOf(id: string, heldFor: number): Promise<RequestStatusReplyType> {
        const row = await lookup(this.#sql, id);
        if (row?.state === 'done') {
            const answer: RequestStatusReplyType = { state: 'done', ok: row.ok === true };
            if (row.status !== null) {
                answer.status = row.status;
            }
            const error = row.reply === null ? undefined : JSON.parse(row.reply)?.error;
            if (typeof error === 'string') {
                answer.error = error;
            }
            return answer;
        }
        if (row?.state === 'pending') {
            return { state: 'interrupted' };
        }
        await recordRefused(this.#sql, id, this.#now());
        return heldFor < RECORD_TRUSTED_FOR_MS ? { state: 'none' } : { state: 'expired' };
    }
}

/** The VRChat endpoint a proxied request is judged against; empty for any other target. */
async function endpointDomainFor(request: Request): Promise<string> {
    if (request.target !== 'webapi') {
        return '';
    }
    // Imported here, as the dispatcher does, so loading this module doesn't pull in upstream's app config.
    const { AppDebug } = await import('../../../vrcx-patched/src/services/appConfig.js');
    return AppDebug.endpointDomain;
}

function reply(httpStatus: number, body: Reply, ran = false): RpcHttpReply {
    return { httpStatus, body, ran };
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : asText(err);
}
