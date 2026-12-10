/**
 * How the link reaches the server: a socket for `/api/sync` and a request
 * for `/api/rpc`. The browser uses its own `WebSocket` and `fetch`; the
 * desktop relays both through its main process, which holds the token.
 */

export type TransportHandlers = {
    open: () => void;
    message: (text: string) => void;
    close: (code: number, reason: string) => void;
};

/**
 * `reply`: the server answered (any status). `refused`: the request
 * certainly never reached it. `unknown`: it may or may not have.
 */
export type RpcTransportResult =
    | { kind: 'reply'; status: number; body: string }
    | { kind: 'refused' }
    | { kind: 'unknown'; error: string };

export interface LinkTransport {
    /** Opens `/api/sync` with the given query string; events of an earlier socket are not reported once a new one opens. */
    open: (query: string, handlers: TransportHandlers) => void;
    close: (code?: number) => void;
    /** Tells a relaying transport that `bytes` of received frames have been dispatched. */
    ack: (bytes: number) => void;
    /** `timeoutMs` null: no timeout, for database maintenance that may run for minutes. */
    rpc: (
        body: string,
        headers: Record<string, string>,
        options: { timeoutMs: number | null }
    ) => Promise<RpcTransportResult>;
}
