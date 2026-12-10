/**
 * The device log line the server is ingesting, carried through the work it
 * starts with `AsyncLocalStorage`. The commit gate reads it: a world-join row
 * written outside it was stamped with the server's own clock by the API path,
 * and is recorded so a replay of the same visit from a desktop's log can find
 * and replace it (`server/src/device/api-rows.ts`).
 *
 * Nothing runs device lines yet, so outside tests there is never a context.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The line being ingested: which device sent it, on which stream, at which number. */
export type IngestContext = {
    deviceId: string;
    stream: string;
    n: number;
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
