/**
 * The `/api/sync` upgrade (docs/specs/single-owner-sync/04-sync-channel.md
 * §4, §4.1, §5, §8): who may connect, and what a refusal looks like.
 *
 * Refusals before the upgrade are plain HTTP answers, so the link can tell
 * them apart: 403 a cookie socket from another origin, 401 no session, 400
 * a malformed query, 503 (with `Retry-After`) an account not initialised yet
 * or too many connections. A client speaking another protocol is accepted
 * and closed at once with 4002, whose reason says which side is newer, so a
 * client can show the right message.
 */
import type http from 'node:http';
import type { Socket } from 'node:net';

import type { WebSocketServer } from 'ws';

import { ConnectQuery } from '../../../shared/protocol/messages.ts';
import { CLOSE_CODES, PROTOCOL } from '../../../shared/protocol/version.ts';
import { readSessionClaims, readSessionToken } from '../http-auth.ts';
import { log } from '../log.ts';
import { refuseCookieRequest, type OriginContext } from '../request-origin.ts';
import type { SyncHub } from './hub.ts';

export const SYNC_PATH = '/api/sync';

/** Connection caps: a stuck tab reconnecting in a loop cannot use up the server. */
export const MAX_SYNC_CONNECTIONS = 32;
export const MAX_SYNC_CONNECTIONS_PER_SESSION = 8;

/** Seconds a client is told to wait before trying again. */
const RETRY_AFTER_SECONDS = 5;

export type SyncUpgradeDeps = {
    handle: import('../db/database.ts').DatabaseHandle;
    wss: WebSocketServer;
    hub: SyncHub;
    originContext: OriginContext;
    /**
     * True once the server has signed in and loaded the friends list; until then clients would run the one-shot
     * initialisers themselves.
     */
    accountReady: () => boolean;
    /** The server's MAJOR.MINOR, for a protocol close's reason. */
    serverVersion: string;
};

function refuse(socket: Socket, status: string, headers: Record<string, string> = {}) {
    const lines = [`HTTP/1.1 ${status}`, 'Connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    socket.destroy();
}

export async function handleSyncUpgrade(
    req: http.IncomingMessage,
    socket: Socket,
    head: Buffer,
    deps: SyncUpgradeDeps
) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const refused = refuseCookieRequest(req, deps.originContext);
    if (refused) {
        log.warn('Cross-origin socket refused', { path: url.pathname, reason: refused });
        refuse(socket, '403 Forbidden');
        return;
    }
    const claims = await readSessionClaims(deps.handle, readSessionToken(req));
    if (!claims) {
        refuse(socket, '401 Unauthorized');
        return;
    }
    const parsed = ConnectQuery.safeParse(Object.fromEntries(url.searchParams));
    if (!parsed.success) {
        refuse(socket, '400 Bad Request');
        return;
    }
    const query = parsed.data;
    // A mismatched client is told so even before the account is ready: it cannot do anything useful until it updates.
    if (query.protocol !== PROTOCOL) {
        deps.wss.handleUpgrade(req, socket, head, (ws) => {
            const reason = JSON.stringify({
                client: query.protocol > PROTOCOL ? 'newer' : 'older',
                serverVersion: deps.serverVersion
            });
            ws.close(CLOSE_CODES.protocol, reason);
        });
        return;
    }
    if (!deps.accountReady()) {
        refuse(socket, '503 Service Unavailable', { 'Retry-After': String(RETRY_AFTER_SECONDS) });
        return;
    }
    const stats = deps.hub.stats();
    if (
        stats.sessions >= MAX_SYNC_CONNECTIONS ||
        (stats.byJti.get(claims.jti) ?? 0) >= MAX_SYNC_CONNECTIONS_PER_SESSION
    ) {
        log.warn('Sync connection refused: too many connections', { sessions: stats.sessions });
        refuse(socket, '503 Service Unavailable', { 'Retry-After': String(RETRY_AFTER_SECONDS) });
        return;
    }
    deps.wss.handleUpgrade(req, socket, head, (ws: any) => {
        // The session this socket lives and dies with: the server's revocation and expiry sweep close it with 4005.
        ws.sessionJti = claims.jti;
        ws.sessionExp = claims.exp;
        ws.isSyncClient = true;
        deps.hub.connect(ws, query, { jti: claims.jti });
    });
}
