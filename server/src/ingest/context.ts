/**
 * The device log line the server is ingesting, carried through the work it
 * starts with `AsyncLocalStorage`. Several parts of the server read it:
 *
 * - The commit gate: a world-join row written outside it was stamped with the server's own clock by the API path, and is
 *   recorded so a replay of the same visit from a desktop's log can find and replace it
 *   (`server/src/device/api-rows.ts`).
 * - The request layer (`lookup-budget.ts`): a user lookup a `replay` line causes is skipped, and while the line's
 *   transaction is open it sends nothing outside the VRChat API, answering from what it remembered of the requests the
 *   line made ahead of it (`server/src/shims/webapi.ts`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The line being ingested: which device sent it, on which stream, at which number. */
export type IngestContext = {
    deviceId: string;
    stream: string;
    n: number;
    /** The device read the line again from its log, rather than as the game wrote it */
    replay?: boolean;
    /**
     * The server closed the device's session at its own time (a close rule,
     * or the seat released): the "left" rows written are recorded as the
     * server's, so an unseen device's cursor skips them.
     */
    serverClose?: boolean;
    /**
     * Set while the line's statements and its saved stream position are one
     * open transaction, which every other writer waits for: a request the line
     * awaited would hold them all for as long as the network took.
     */
    inTransaction?: boolean;
    /**
     * Set while the line's outside requests are made ahead of its
     * transaction: the request layer remembers their answers for it.
     */
    prefetch?: boolean;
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
