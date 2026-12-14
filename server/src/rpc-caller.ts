/**
 * Which caller a database write is running for: the server's own store graph,
 * or a client over `/api/rpc`. `server/src/feed-dedup.ts` uses it to tell the
 * server's write of an event from a client's write of the same event, without
 * trusting the client's clock (see that file's doc comment).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The server's own pipeline processing and background work. */
export const SERVER_CALLER = 'server';

/** An RPC caller that did not name itself with `X-Vrcx-Client`. */
const UNNAMED_CLIENT = 'client';

const storage = new AsyncLocalStorage();

/**
 * Runs `fn` as the given RPC client.
 *
 * @param clientId The normalised `X-Vrcx-Client` value
 */
export function runAsRpcClient<T>(clientId: string | null | undefined, fn: () => T): T {
    return storage.run(clientId ? `client:${clientId}` : UNNAMED_CLIENT, fn);
}

/** @returns The current caller: `server`, or one id per client */
export function currentCaller(): string {
    return (storage.getStore() as string | undefined) ?? SERVER_CALLER;
}

/**
 * Runs `fn` as the server, whatever caller it was reached from: for work the
 * server does on its own account after a client's request, such as applying
 * what the client fetched, whose own writes and requests are the server's.
 */
export function runAsServer<T>(fn: () => T): T {
    return storage.run(SERVER_CALLER, fn);
}
