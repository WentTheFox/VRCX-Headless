/**
 * The `/api/sync` upgrade (docs/architecture/sync-channel.md):
 * who may connect, and what a refusal looks like.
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

/**
 * Sockets accepted only to be closed for speaking another protocol, per hub,
 * until their close completes. They count against the caps: an authenticated
 * peer that withholds its close acknowledgement would otherwise hold sockets
 * the hub never sees.
 */
const closingMismatched = new WeakMap<SyncHub, { total: number; byJti: Map<string, number> }>();

function mismatchedFor(hub: SyncHub) {
    let counts = closingMismatched.get(hub);
    if (counts === undefined) {
        counts = { total: 0, byJti: new Map() };
        closingMismatched.set(hub, counts);
    }
    return counts;
}

/**
 * Whether one more connection for `jti` would pass a cap. A connection that
 * replaces the hub's one for the same client id does not add one, so a client
 * whose dropped socket still looks open can come back at the cap.
 */
function overCap(hub: SyncHub, jti: string, clientId: string | null): boolean {
    const stats = hub.stats();
    const mismatched = mismatchedFor(hub);
    let total = stats.sessions + mismatched.total;
    let forJti = (stats.byJti.get(jti) ?? 0) + (mismatched.byJti.get(jti) ?? 0);
    const replaced = clientId === null ? undefined : stats.clients.find((client) => client.clientId === clientId);
    if (replaced !== undefined) {
        total -= 1;
        if (replaced.jti === jti) {
            forJti -= 1;
        }
    }
    return total >= MAX_SYNC_CONNECTIONS || forJti >= MAX_SYNC_CONNECTIONS_PER_SESSION;
}

function refuseTooMany(socket: Socket, hub: SyncHub) {
    log.warn('Sync connection refused: too many connections', { sessions: hub.stats().sessions });
    refuse(socket, '503 Service Unavailable', { 'Retry-After': String(RETRY_AFTER_SECONDS) });
}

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
    // Nothing listens on the raw socket until `ws` takes it over: a reset while the session is checked would
    // otherwise be an unhandled error that stops the server.
    const onSocketError = (err: Error) => {
        log.debug('Sync socket failed before its upgrade', { message: err.message });
        socket.destroy();
    };
    socket.on('error', onSocketError);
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
        if (overCap(deps.hub, claims.jti, null)) {
            refuseTooMany(socket, deps.hub);
            return;
        }
        const mismatched = mismatchedFor(deps.hub);
        mismatched.total += 1;
        mismatched.byJti.set(claims.jti, (mismatched.byJti.get(claims.jti) ?? 0) + 1);
        deps.wss.handleUpgrade(req, socket, head, (ws) => {
            socket.off('error', onSocketError);
            // Never handed to a ClientSession, whose handler it would otherwise have: a bad frame while the close
            // completes is an `error` event.
            ws.on('error', (err) => log.debug('Sync socket closed for its protocol failed', { message: err.message }));
            ws.once('close', () => {
                mismatched.total -= 1;
                const left = (mismatched.byJti.get(claims.jti) ?? 1) - 1;
                if (left > 0) {
                    mismatched.byJti.set(claims.jti, left);
                } else {
                    mismatched.byJti.delete(claims.jti);
                }
            });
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
    if (overCap(deps.hub, claims.jti, query.client)) {
        refuseTooMany(socket, deps.hub);
        return;
    }
    deps.wss.handleUpgrade(req, socket, head, (ws: any) => {
        socket.off('error', onSocketError);
        // The session this socket lives and dies with: the server's revocation and expiry sweep close it with 4005.
        ws.sessionJti = claims.jti;
        ws.sessionExp = claims.exp;
        deps.hub.connect(ws, query, { jti: claims.jti });
    });
}
