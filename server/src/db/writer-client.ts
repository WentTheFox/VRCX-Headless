/**
 * Starts the writer worker (`writer-worker.ts`) and talks to it.
 *
 * Arguments are coerced here, on the main thread, before they are posted: a
 * bad bind fails as it does with the in-process shim, and a `Map` or a `Date`
 * never has to cross the thread boundary.
 *
 * If the worker dies unexpectedly, every pending request is rejected and the
 * `onExit` callbacks run. The caller is expected to exit the process: a worker
 * respawned in the same process could resume in the middle of a transaction.
 */
import { Worker } from 'node:worker_threads';

import { normaliseArgs, type SQLiteArgs, type StatementMethod } from './driver.ts';
import { fenceFlag } from './fence.ts';
import type { CheckpointMode, WriterReady, WriterReply, WriterRequest, WriterWorkerData } from './worker-protocol.ts';

/** How long `close` waits for the worker to confirm before terminating it. */
export const CLOSE_DEADLINE_MS = 2000;

/** A request as the caller gives it: `args` not yet coerced, no id. */
export type WriterCall =
    | { kind: 'statement'; method: StatementMethod; sql: string; args?: SQLiteArgs; inTransactionOnly?: boolean }
    | { kind: 'exec'; sql: string }
    | { kind: 'checkpoint'; mode: CheckpointMode; busyTimeoutMs?: number };

export type WriterClient = {
    /**
     * Resolves with the worker's reply, `ok: false` included (a statement that
     * failed in SQLite). Rejects only when the argument cannot be bound, or the
     * worker has closed or died.
     */
    post(call: WriterCall): Promise<WriterReply>;
    /**
     * Closes the connection; terminates the worker if it does not confirm within `deadlineMs`.
     * `'exited'` when the worker went away by itself first.
     */
    close(deadlineMs?: number): Promise<'closed' | 'terminated' | 'exited'>;
    /** Called once if the worker exits or fails when it was not asked to close. */
    onExit(callback: (err: Error) => void): void;
    /** Requests posted and not yet answered. */
    readonly pending: number;
};

export type WriterOptions = {
    readOnly?: boolean;
    /** Defaults to the process's fence flag */
    fence?: Int32Array;
    cacheSize?: number;
    /** For tests: another worker entry */
    workerUrl?: URL;
};

/** An error that keeps the driver's `code` and `errcode`, as an in-process call would have thrown. */
export function replyError(reply: Extract<WriterReply, { ok: false }>): Error {
    const err = new Error(reply.message) as Error & { code?: string; errcode?: number };
    if (reply.code !== undefined) {
        err.code = reply.code;
    }
    if (reply.errcode !== undefined) {
        err.errcode = reply.errcode;
    }
    return err;
}

/**
 * Starts the worker and resolves once its connection is open.
 *
 * @throws The driver's error when the file cannot be opened
 */
export async function startWriterWorker(databasePath: string, options: WriterOptions = {}): Promise<WriterClient> {
    const { readOnly = false, fence = fenceFlag, cacheSize, workerUrl } = options;
    const data: WriterWorkerData = { databasePath, readOnly, fence, cacheSize };
    // No execArgv: the worker needs none of the main thread's loader hooks.
    const worker = new Worker(workerUrl ?? new URL('./writer-worker.ts', import.meta.url), {
        workerData: data,
        execArgv: []
    });

    const pending: Map<number, { resolve: (reply: WriterReply) => void; reject: (err: Error) => void }> = new Map();
    const exitCallbacks: ((err: Error) => void)[] = [];
    let nextId = 1;
    let closing = false;
    let closed: Promise<'closed' | 'terminated' | 'exited'> | null = null;
    /** Set once the worker can take no more requests */
    let gone: Error | null = null;

    const failAll = (err: Error) => {
        gone ??= err;
        for (const { reject } of pending.values()) {
            reject(err);
        }
        pending.clear();
    };

    await new Promise<void>((resolve, reject) => {
        const onEarlyError = (err: Error) => reject(err);
        const onEarlyExit = (code: number) =>
            reject(new Error(`The database writer exited with code ${code} while starting`));
        worker.once('error', onEarlyError);
        worker.once('exit', onEarlyExit);
        worker.once('message', (message: WriterReady) => {
            worker.off('error', onEarlyError);
            worker.off('exit', onEarlyExit);
            if (message.kind === 'ready') {
                resolve();
            } else {
                // The same details the in-process connection's error carries.
                const err = new Error(message.message) as Error & { code?: string; errcode?: number };
                if (message.code !== undefined) {
                    err.code = message.code;
                }
                if (message.errcode !== undefined) {
                    err.errcode = message.errcode;
                }
                reject(err);
            }
        });
    });

    worker.on('message', (reply: WriterReply) => {
        const entry = pending.get(reply.id);
        if (entry) {
            pending.delete(reply.id);
            entry.resolve(reply);
        }
    });

    let reported = false;
    const unexpected = (err: Error) => {
        failAll(err);
        if (closing || reported) {
            return;
        }
        reported = true;
        for (const callback of exitCallbacks) {
            callback(err);
        }
    };
    worker.on('error', (err) => unexpected(err instanceof Error ? err : new Error(String(err))));
    let exited = false;
    worker.on('exit', (code) => {
        exited = true;
        unexpected(new Error(`The database writer exited with code ${code}`));
    });

    const send = (request: WriterRequest): Promise<WriterReply> => {
        if (gone !== null) {
            return Promise.reject(gone);
        }
        return new Promise((resolve, reject) => {
            pending.set(request.id, { resolve, reject });
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window: the second argument is a transfer list
            worker.postMessage(request);
        });
    };

    /** Asks the worker to close its connection; terminates it at the deadline. */
    const closeWorker = async (deadlineMs: number): Promise<'closed' | 'terminated' | 'exited'> => {
        const confirmed = send({ id: nextId++, kind: 'close' }).then(
            (reply) => reply.ok,
            () => false
        );
        closing = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), deadlineMs);
        });
        const confirmedInTime = await Promise.race([confirmed, timedOut]);
        clearTimeout(timer);
        // Gone by itself (it died, before or during the close): nothing was terminated.
        const outcome = confirmedInTime ? 'closed' : exited ? 'exited' : 'terminated';
        failAll(
            new Error(
                outcome === 'closed'
                    ? 'The database writer is closed'
                    : outcome === 'exited'
                      ? 'The database writer exited before it confirmed the close'
                      : 'The database writer did not close in time and was terminated'
            )
        );
        await worker.terminate();
        return outcome;
    };

    return {
        post(call) {
            if (closing) {
                return Promise.reject(new Error('The database writer is closed'));
            }
            const id = nextId++;
            if (call.kind === 'exec') {
                return send({ id, kind: 'exec', sql: call.sql });
            }
            if (call.kind === 'checkpoint') {
                return send({ id, kind: 'checkpoint', mode: call.mode, busyTimeoutMs: call.busyTimeoutMs });
            }
            let args;
            try {
                args = normaliseArgs(call.args);
            } catch (err) {
                return Promise.reject(err);
            }
            return send({
                id,
                kind: 'statement',
                method: call.method,
                sql: call.sql,
                ...(args ? { args } : {}),
                ...(call.inTransactionOnly === true ? { inTransactionOnly: true } : {})
            });
        },

        close(deadlineMs = CLOSE_DEADLINE_MS) {
            closed ??= closeWorker(deadlineMs);
            return closed;
        },

        onExit(callback) {
            exitCallbacks.push(callback);
        },

        get pending() {
            return pending.size;
        }
    };
}
