/**
 * The device log line the server is ingesting, carried through the work it
 * starts with `AsyncLocalStorage`. Several parts of the server read it:
 *
 * - The commit gate: a world-join row written outside it was stamped with the server's own clock by the API path, and is
 *   recorded so a replay of the same visit from a desktop's log can find and replace it
 *   (`server/src/device/api-rows.ts`).
 * - The dry run (`dry-run.ts`): in a `dryRun` context the game-log writers compute their row and store nothing, and the
 *   database refuses any other write.
 * - The request layer (`lookup-budget.ts`): a user lookup a `replay` line causes is skipped.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The line being ingested: which device sent it, on which stream, at which number. */
export type IngestContext = {
    deviceId: string;
    stream: string;
    n: number;
    /** The device read the line again from its log, rather than as the game wrote it */
    replay?: boolean;
    /** Rows are computed and compared with the desktop's, not stored */
    dryRun?: boolean;
    /** The line as received, for the dry run's difference log */
    item?: string[];
};

const storage = new AsyncLocalStorage<IngestContext>();

/** Runs `fn`, and the work it starts, as the ingest of one device line. */
export function runInIngestContext<T>(context: IngestContext, fn: () => T): T {
    return storage.run(context, fn);
}

/** The line being ingested, or null for any other work. */
export function currentIngestContext(): IngestContext | null {
    return storage.getStore() ?? null;
}

/** Runs `fn` as work of the server's own, outside any line's context: a lookup the line was allowed to make. */
export function outsideIngestContext<T>(fn: () => T): T {
    return storage.exit(fn);
}
