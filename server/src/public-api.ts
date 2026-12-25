/**
 * The API-key-authenticated surface under `/api/v1/*`, for external consumers (a stream overlay, a Discord bot, a
 * personal site…). Apart from changing the account's status (scope `status:write`), everything here reads the server's
 * local cache — the SQLite database and the already-logged-in VRChat user. The one exception is a user the cache lacks
 * or holds stale: `resolveUser` fetches it once, shares the request between concurrent callers and remembers a failure
 * for a while, so a misbehaving consumer can't burn the account's rate limit.
 *
 * Deliberately a hand-written allowlist of endpoints, not a window onto
 * `/api/rpc`: each route (`./public-api-routes.ts`, which also generates the
 * OpenAPI spec) names the one scope that unlocks it and shapes its own
 * response, so internal database/config details never become a public contract.
 */
import http from 'node:http';
import https from 'node:https';

import { authenticateApiKey, readApiKey, SCOPES } from './api-keys.ts';
import { log } from './log.ts';
import { openPresenceStream } from './presence-stream.ts';
import type { PresenceFeed } from './presence.ts';
import { resolveUser } from './user-cache.ts';
import { allowedMethods, buildOpenApiSpec, matchRoute } from './public-api-routes.ts';

const MAX_BODY_BYTES = 64 * 1024; // a 50-id batch is ~2 KiB; this is already generous

/**
 * @returns The parsed JSON body; throws on oversize or invalid JSON
 */
function readJsonBody(req: import('node:http').IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        req.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * @returns `null` when the
 * path isn't a `/api/v1/*` route at all, so the caller falls through
 */
export async function handlePublicApi(
    handle: import('./db/database.ts').DatabaseHandle,
    req: import('node:http').IncomingMessage,
    url: URL,
    options: {
        apiEnabled?: boolean;
        getCurrentUser?: () => any;
        getCachedUser?: (id: string) => any;
        fetchUser?: (id: string) => Promise<any>;
        getFriends?: () => any[];
        getNote?: (id: string) => string | undefined;
        getPresence?: () => PresenceFeed | null;
    }
): Promise<{ status: number; body?: any; stream?: (res: import('node:http').ServerResponse) => void } | null> {
    // Opt-in: with the API disabled the routes don't exist at all (callers
    // fall through to their ordinary 404), so nothing is probeable.
    if (!options.apiEnabled) {
        return null;
    }
    if (!url.pathname.startsWith('/api/v1/') && url.pathname !== '/api/v1') {
        return null;
    }
    // GET everywhere; POST only on the routes that declare it (batch lookups
    // whose id list is too long for a URL). Only a PUT route changes anything.
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PUT') {
        return {
            status: 405,
            body: { ok: false, error: 'GET, POST or PUT only' }
        };
    }
    // The spec describes the API but exposes no data, so it needs no key.
    if (req.method === 'GET' && url.pathname === '/api/v1/openapi.json') {
        return { status: 200, body: buildOpenApiSpec(SCOPES) };
    }
    const key = await authenticateApiKey(handle, readApiKey(req));
    if (!key) {
        return {
            status: 401,
            body: { ok: false, error: 'Missing, invalid or expired API key' }
        };
    }
    const matched = matchRoute(url.pathname, req.method);
    if (!matched) {
        return allowedMethods(url.pathname).length > 0
            ? { status: 405, body: { ok: false, error: `${req.method} not allowed here` } }
            : { status: 404, body: { ok: false, error: 'Not found' } };
    }
    if (!key.scopes.includes(matched.route.scope)) {
        return {
            status: 403,
            body: { ok: false, error: `Key lacks scope ${matched.route.scope}` }
        };
    }
    let body;
    if (req.method === 'POST' || req.method === 'PUT') {
        try {
            body = await readJsonBody(req);
        } catch (err) {
            return { status: 400, body: { ok: false, error: err.message } };
        }
    }
    const result = await matched.route.handler({
        handle,
        body,
        getCurrentUser: () => options.getCurrentUser?.(),
        getCachedUser: (id) => options.getCachedUser?.(id) ?? null,
        resolveUser: (id) =>
            resolveUser(id, {
                getCachedUser: (uid) => options.getCachedUser?.(uid) ?? null,
                fetchUser: options.fetchUser
            }),
        getFriends: () => options.getFriends?.() ?? [],
        noteFor: (id) => (key.scopes.includes('notes:read') ? { note: options.getNote?.(id) || null } : {}),
        presence: options.getPresence?.() ?? null,
        url,
        params: matched.params
    });
    const { stream } = result;
    return {
        status: result.status,
        body: result.body,
        ...(stream ? { stream: (res) => openPresenceStream(res, stream, key) } : {})
    };
}

/**
 * A listener that serves *only* `/api/v1/*`, for exposing the read-only API
 * publicly while the main `serve` listener (login, `/api/rpc`, WebSockets,
 * key management, web client) stays private. Everything else, including
 * `/api/keys` and upgrade requests, doesn't exist here: 404 / socket closed.
 */
export function createPublicApiServer(
    handle: import('./db/database.ts').DatabaseHandle,
    options: {
        apiEnabled?: boolean;
        getCurrentUser?: () => any;
        tls?: { cert: Buffer | string; key: Buffer | string };
        [key: string]: any;
    } = {}
): import('node:http').Server {
    const respond = async (req, res) => {
        let result;
        try {
            const url = new URL(req.url, 'http://localhost');
            result = (await handlePublicApi(handle, req, url, options)) ?? {
                status: 404,
                body: { ok: false, error: 'Not found' }
            };
        } catch (err) {
            log.error('Public API request failed', {
                path: req.url?.split('?')[0],
                message: err.message,
                stack: err.stack
            });
            result = {
                status: 500,
                body: { ok: false, error: 'Internal error' }
            };
        }
        if (result.stream) {
            result.stream(res);
            return;
        }
        const payload = JSON.stringify(result.body);
        res.writeHead(result.status, {
            'Content-Type': 'application/json;charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
            'Cache-Control': 'no-store'
        });
        res.end(payload);
    };
    const listener = (req, res) => {
        respond(req, res).catch((err) => {
            log.error('Public API response failed', { path: req.url?.split('?')[0], message: err.message });
            res.destroy();
        });
    };
    const server = options.tls
        ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, listener)
        : http.createServer(listener);
    server.on('upgrade', (_req, socket) => socket.destroy());
    return server;
}

/**
 * The single opt-in switch for the whole external API (`/api/v1/*`, key
 * management, and the optional public listener). Off unless explicitly set.
 */
export function isApiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true|yes|on)$/i.test(env.VRCX_API_ENABLED ?? '');
}
