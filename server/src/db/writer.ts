/**
 * What the writer worker does with each request (`writer-worker.ts` is the
 * thread's entry; this module has no thread of its own, so it can be tested
 * in-process).
 *
 * - Rows, errors and pragmas are exactly the in-process shim's (`driver.ts`): the driver's error text passes through
 *   unchanged, because upstream's `handleSQLiteError` matches on it.
 * - The fence (`fence.ts`) is read before every request. Once it is set, every statement fails with the fence's text, and
 *   an open transaction is rolled back rather than ever committed.
 * - Every reply says whether a transaction is open afterwards: that is how the main thread learns a transaction opened or
 *   closed, whatever statement did it.
 */
import { BUSY_TIMEOUT_MS, openConnection, runStatement } from './driver.ts';
import { FENCE_MESSAGE, isFenced } from './fence.ts';
import { StatementCache } from './statement-cache.ts';
import {
    TRANSACTION_ENDED_CODE,
    type CheckpointRequest,
    type WriterReply,
    type WriterRequest,
    type WriterWorkerData
} from './worker-protocol.ts';
import { asText } from '../../../shared/protocol/text.ts';

/**
 * The most the write-ahead log keeps on disk after a checkpoint, in bytes.
 * Without a limit it stays at its largest size since the last restart.
 */
export const JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;

export type Writer = { handle(request: WriterRequest): WriterReply };

/** The fields of a driver error that cross the thread boundary. */
export function errorFields(err: unknown): { message: string; code?: string; errcode?: number } {
    if (err instanceof Error) {
        const { code, errcode } = err as Error & { code?: unknown; errcode?: unknown };
        return {
            message: err.message,
            ...(typeof code === 'string' ? { code } : {}),
            ...(typeof errcode === 'number' ? { errcode } : {})
        };
    }
    return { message: asText(err) };
}

/**
 * Opens the connection.
 *
 * @throws The driver's error when the file cannot be opened
 */
export function openWriter({ databasePath, readOnly, fence, cacheSize }: WriterWorkerData): Writer {
    const db = openConnection(databasePath, { readOnly });
    if (!readOnly) {
        db.exec(`PRAGMA journal_size_limit=${JOURNAL_SIZE_LIMIT}`);
    }
    const cache = new StatementCache(db, cacheSize);

    const inTransaction = () => db.isOpen && db.isTransaction;

    /** Rolls back an open transaction; closing the connection would too, so a failure here is not reported. */
    const rollBack = () => {
        if (inTransaction()) {
            try {
                db.exec('ROLLBACK');
            } catch {
                // Closing the connection rolls it back as well.
            }
        }
    };

    const checkpoint = ({ mode, busyTimeoutMs }: CheckpointRequest): number[] => {
        // Fixed text: `mode` comes from the main thread, but never as SQL.
        const sql = mode === 'TRUNCATE' ? 'PRAGMA wal_checkpoint(TRUNCATE)' : 'PRAGMA wal_checkpoint(PASSIVE)';
        if (busyTimeoutMs === undefined) {
            return db
                .prepare(sql)
                .all()
                .map((row) => Object.values(row))[0] as number[];
        }
        db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
        try {
            return db
                .prepare(sql)
                .all()
                .map((row) => Object.values(row))[0] as number[];
        } finally {
            db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
        }
    };

    const run = (request: WriterRequest): unknown => {
        if (request.kind === 'close') {
            if (db.isOpen) {
                if (isFenced(fence)) {
                    rollBack();
                }
                cache.clear();
                db.close();
            }
            return null;
        }
        if (isFenced(fence)) {
            rollBack();
            throw new Error(FENCE_MESSAGE);
        }
        if (request.kind === 'exec') {
            db.exec(request.sql);
            return null;
        }
        if (request.kind === 'checkpoint') {
            return checkpoint(request);
        }
        if (request.inTransactionOnly === true && !inTransaction()) {
            throw Object.assign(new Error('The transaction this statement belongs to has ended'), {
                code: TRANSACTION_ENDED_CODE
            });
        }
        const params = request.args && Object.keys(request.args).length > 0 ? request.args : undefined;
        const statement = cache.prepare(request.sql, params !== undefined);
        return runStatement(statement, request.method, params);
    };

    return {
        handle(request) {
            try {
                const result = run(request);
                return { id: request.id, ok: true, result, inTransaction: inTransaction() };
            } catch (err) {
                return { id: request.id, ok: false, ...errorFields(err), inTransaction: inTransaction() };
            }
        }
    };
}
