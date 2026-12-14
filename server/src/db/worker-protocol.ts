/**
 * The messages between the main thread and the writer worker
 * (`writer-worker.ts`, started by `writer-client.ts`).
 *
 * Every reply carries `inTransaction`, the connection's state after the
 * request ran: it is how the main thread knows when a transaction opened or
 * closed, whatever statement did it.
 */
import type { BindValue, StatementMethod } from './driver.ts';

/** One statement of the `window.SQLite` contract. `args` is already coerced on the main thread. */
export type StatementRequest = {
    id: number;
    kind: 'statement';
    method: StatementMethod;
    sql: string;
    args?: Record<string, BindValue>;
    /**
     * Refuse to run it unless a transaction is open, with
     * {@link TRANSACTION_ENDED_CODE}: a statement of a call whose transaction
     * an error has ended, already posted, must not be committed on its own.
     */
    inTransactionOnly?: boolean;
};

/** The `code` of a statement refused because its transaction had ended. */
export const TRANSACTION_ENDED_CODE = 'VRCX_TRANSACTION_ENDED';

/** SQL the server itself runs, not through the contract: a `ROLLBACK`, a checkpoint, a pragma. */
export type ExecRequest = { id: number; kind: 'exec'; sql: string };

/**
 * `PRAGMA wal_checkpoint(mode)`. With `busyTimeoutMs`, the connection waits
 * only that long for readers and writers in its way, so a busy database means
 * "not this time" rather than a stalled writer; the usual timeout is restored
 * afterwards. Replies with the pragma's row: busy (1 when it could not
 * finish), WAL frames, frames checkpointed.
 */
export type CheckpointRequest = {
    id: number;
    kind: 'checkpoint';
    mode: CheckpointMode;
    busyTimeoutMs?: number;
};

export type CheckpointMode = 'PASSIVE' | 'TRUNCATE';

/** Closes the connection; the worker replies once it is closed. */
export type CloseRequest = { id: number; kind: 'close' };

export type WriterRequest = StatementRequest | ExecRequest | CheckpointRequest | CloseRequest;

export type WriterReply =
    | { id: number; ok: true; result: unknown; inTransaction: boolean }
    | { id: number; ok: false; message: string; code?: string; errcode?: number; inTransaction: boolean };

/** The worker's first message: the connection is open, or why it could not be. */
export type WriterReady = { kind: 'ready' } | { kind: 'open-failed'; message: string; code?: string; errcode?: number };

/** What the worker is started with. */
export type WriterWorkerData = {
    databasePath: string;
    readOnly: boolean;
    /** The shared fence flag (`fence.ts`) */
    fence: Int32Array;
    /** Prepared statements to keep; see `statement-cache.ts` */
    cacheSize?: number;
};
