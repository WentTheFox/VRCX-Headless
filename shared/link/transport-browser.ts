/**
 * The browser's transport: its own `WebSocket` to `/api/sync` and `fetch`
 * to `/api/rpc`, both same-origin with the session cookie. A browser cannot
 * tell a request that never left from one whose answer was lost, so every
 * network failure is `unknown`.
 */
import type { LinkTransport, RpcTransportResult, TransportHandlers } from './transport.ts';

export function createBrowserTransport({
    origin = '',
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = (...args: Parameters<typeof fetch>) => globalThis.fetch(...args)
}: {
    /** The server's origin; the page's own when empty, and RPC then goes to a relative URL. */
    origin?: string;
    /** Captured before the shims replace `window.WebSocket` with the stand-in. */
    WebSocketImpl?: typeof WebSocket;
    fetchImpl?: typeof fetch;
} = {}): LinkTransport {
    let socket: WebSocket | null = null;

    function open(query: string, handlers: TransportHandlers) {
        close();
        const base = origin || globalThis.location.origin;
        const url = `${base.replace(/^http/, 'ws')}/api/sync?${query}`;
        const current = new WebSocketImpl(url);
        socket = current;
        const live = () => socket === current;
        current.addEventListener('open', () => {
            if (live()) handlers.open();
        });
        current.addEventListener('message', (event: MessageEvent) => {
            if (live()) handlers.message(String(event.data));
        });
        current.addEventListener('close', (event: CloseEvent) => {
            if (live()) {
                socket = null;
                handlers.close(event.code, event.reason);
            }
        });
    }

    function close(code?: number) {
        const current = socket;
        socket = null;
        if (current && current.readyState < 2) {
            current.close(code);
        }
    }

    async function rpc(
        body: string,
        headers: Record<string, string>,
        { timeoutMs }: { timeoutMs: number }
    ): Promise<RpcTransportResult> {
        try {
            const response = await fetchImpl(origin ? `${origin}/api/rpc` : '/api/rpc', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', ...headers },
                body,
                signal: AbortSignal.timeout(timeoutMs)
            });
            return { kind: 'reply', status: response.status, body: await response.text() };
        } catch (err) {
            return { kind: 'unknown', error: err instanceof Error ? err.message : String(err) };
        }
    }

    return { open, close, ack: () => {}, rpc };
}
