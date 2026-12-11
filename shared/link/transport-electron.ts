/**
 * The link's transport in the desktop client: the main process holds the
 * `/api/sync` socket and makes the RPC requests, because only it has the
 * server token (`src-electron/serverConnection.js`), and relays both over
 * the preload's `window.vrcxDesktopAgent`.
 *
 * The main process names the query each `open`, `close` and
 * `versionMismatch` event belongs to, and the renderer takes messages only
 * once its own socket has opened, so an earlier socket's events still in
 * flight are not taken for the new one's.
 */
import { CLOSE_CODES } from '../protocol/version.ts';
import type { LinkTransport, RpcTransportResult, TransportHandlers } from './transport.ts';

export type SyncEvent =
    | { type: 'open'; query: string }
    | { type: 'message'; data: string }
    | { type: 'close'; query: string; code: number; reason: string }
    | { type: 'versionMismatch'; query: string; client: 'newer' | 'older'; serverVersion: string | null };

export type DesktopRpcReply =
    | { httpStatus: number; body: string }
    | { transportError: 'refused' | 'unknown'; error?: string }
    | { ok: false; error: string };

/** The members of the preload's `window.vrcxDesktopAgent` the link uses. */
export type DesktopSyncAgent = {
    syncConnect: (query: string) => void;
    syncClose: () => void;
    syncAck: (bytes: number) => void;
    onSyncEvent: (callback: (event: SyncEvent) => void) => void;
    rpc: (
        body: string,
        headers: Record<string, string>,
        options: { timeoutMs: number | null }
    ) => Promise<DesktopRpcReply>;
};

const MISMATCH_ERROR = 'versionMismatch';

export function createElectronTransport(agent: DesktopSyncAgent): LinkTransport {
    let handlers: TransportHandlers | null = null;
    let query: string | null = null;
    let opened = false;

    /** Ends the current socket as far as the link is concerned, and tells it why. */
    function closeCurrent(code: number, reason: string) {
        const current = handlers;
        handlers = null;
        query = null;
        opened = false;
        current?.close(code, reason);
    }

    agent.onSyncEvent((event) => {
        if (!handlers) {
            return;
        }
        if (event.type === 'message') {
            if (opened) {
                handlers.message(event.data);
            } else {
                // Still acknowledged, so the main process's count stays true.
                agent.syncAck(event.data.length);
            }
            return;
        }
        if (event.query !== query) {
            return;
        }
        if (event.type === 'open') {
            opened = true;
            handlers.open();
        } else if (event.type === 'close') {
            closeCurrent(event.code, event.reason ?? '');
        } else if (event.type === 'versionMismatch') {
            closeCurrent(
                CLOSE_CODES.protocol,
                JSON.stringify({ client: event.client, serverVersion: event.serverVersion ?? '' })
            );
        }
    });

    function open(nextQuery: string, nextHandlers: TransportHandlers) {
        handlers = nextHandlers;
        query = nextQuery;
        opened = false;
        agent.syncConnect(nextQuery);
    }

    function close() {
        handlers = null;
        query = null;
        opened = false;
        agent.syncClose();
    }

    function ack(bytes: number) {
        agent.syncAck(bytes);
    }

    async function rpc(
        body: string,
        headers: Record<string, string>,
        options: { timeoutMs: number | null }
    ): Promise<RpcTransportResult> {
        let reply: DesktopRpcReply;
        try {
            reply = await agent.rpc(body, headers, options);
        } catch (err) {
            return { kind: 'unknown', error: err instanceof Error ? err.message : String(err) };
        }
        if ('httpStatus' in reply) {
            return { kind: 'reply', status: reply.httpStatus, body: reply.body };
        }
        if ('transportError' in reply) {
            return reply.transportError === 'refused'
                ? { kind: 'refused' }
                : { kind: 'unknown', error: reply.error ?? 'no reply' };
        }
        if (reply?.error === MISMATCH_ERROR) {
            // The main process's gate: this app is newer than the server.
            closeCurrent(CLOSE_CODES.protocol, JSON.stringify({ client: 'newer', serverVersion: '' }));
            return {
                kind: 'reply',
                status: 200,
                body: JSON.stringify({ ok: false, error: 'versionMismatch: this app is newer than the server' })
            };
        }
        return { kind: 'unknown', error: reply?.error ?? 'Unexpected reply from the main process' };
    }

    return { open, close, ack, rpc };
}
