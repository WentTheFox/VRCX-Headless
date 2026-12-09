/**
 * The phase 3 HTTP/WS transport: TOTP auth → session cookie, the
 * generic `/api/rpc` dispatcher (`server/src/rpc.ts`), and the `/api/stream`
 * pipeline fan-out (`server/src/pipeline-relay.ts`). Raw `node:http` — three
 * routes plus one WS upgrade doesn't justify a framework — with the `ws`
 * package for the WebSocket *server* role specifically, since Node's
 * built-in `WebSocket` only covers the client role (already what the
 * pipeline connection itself uses).
 *
 * Phase 4 settled the previously-open "same-origin vs. separate deployment"
 * question in favour of same-origin: this file also serves the built web
 * client (`npm run prod-web`'s `build/html-web`) as static files, so the
 * browser only ever talks to its own origin and CORS never becomes a
 * question that needs an answer.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import { WebSocketServer } from 'ws';

import { desktopAgent } from './agent.ts';
import { API_KEYS_PAGE } from './api-keys-page.ts';
import { createApiKey, listApiKeys, revokeApiKey, SCOPES } from './api-keys.ts';
import { ImportError, receiveImport } from './db/import.ts';
import { groupInstanceRelay } from './group-instance-relay.ts';
import {
    checkTotpCode,
    createSession,
    destroySession,
    hasServerTotp,
    loadRevokedSessions,
    onSessionReplaced,
    onSessionRevoked,
    readBearerToken,
    refreshSession,
    readSessionClaims,
    readSessionToken,
    SESSION_COOKIE_NAME,
    SESSION_TTL_MS,
    setServerTotp,
    validateSession
} from './http-auth.ts';
import { log } from './log.ts';
import { publicOriginFromEnv, refuseCookieRequest, type OriginContext } from './request-origin.ts';
import {
    finishWebLogin,
    OIDC_STATE_COOKIE_NAME,
    OidcDenied,
    pollDeviceLogin,
    startDeviceLogin,
    startWebLogin
} from './oidc.ts';
import { pipelineRelay } from './pipeline-relay.ts';
import { handlePublicApi } from './public-api.ts';
import { configChangeFrame, configMessage, normalizeClientId } from './config-sync.ts';
import { rpcReplacer } from '../../shared/protocol/codec.ts';
import { Gateway } from './db/gateway.ts';
import { collectHealth, EventLoopDelay, healthLogFields } from './http/health.ts';
import { RpcReliability } from './http/rpc-reliability.ts';
import { CLOSE_CODES } from '../../shared/protocol/version.ts';
import { runAsRpcClient } from './rpc-caller.ts';
import type { SyncHub } from './sync/hub.ts';
import { handleSyncUpgrade, SYNC_PATH } from './sync/upgrade.ts';
import { checkForUpdateSafe } from './update-check.ts';
import { getUpdateInfo } from './update-release.ts';
import { checkForWebBundleUpdate, getWebClientRoots, readServedWebBundle } from './web-bundle.ts';
import { generateTotpSecret, totpProvisioningUri, verifyTotpCode } from './totp.ts';

/** Every route that only exists for the 6-digit code. */
const TOTP_ROUTES = new Set([
    '/api/login',
    '/api/web/login',
    '/api/totp/setup',
    '/api/totp/confirm',
    '/api/web/totp/confirm'
]);

/** Close code for a socket whose session was logged out or expired. */
export const SESSION_ENDED_CLOSE_CODE = 4005;

/** How often sockets are checked for a session that has expired. */
const SESSION_EXPIRY_SWEEP_MS = 60 * 1000;

/** The session a sync connection's socket belongs to now (a refresh moves it). */
function jtiOf(session: { socket: unknown }): string | undefined {
    return (session.socket as { sessionJti?: string }).sessionJti;
}

/** The largest frame a sync client may send the server; it sends none of its own. */
const SYNC_MAX_PAYLOAD_BYTES = 1024;

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB: every route but a signed-in /api/rpc
/**
 * A signed-in `/api/rpc` call carries upstream's bulk writes, which upstream
 * makes in-process with no size limit at all. Rebuilding one person's
 * Activity cache sends every session in one `replaceActivitySessionsV2` call
 * (about 105 bytes each, up to ten years of history), and 10,000 sessions
 * already passed 1 MiB: the request was dropped, while the cursor write that
 * follows it succeeded, leaving a cache with a cursor and no sessions that
 * never rebuilt. The size is only read once the session has been checked.
 */
const MAX_RPC_BODY_BYTES = 64 * 1024 * 1024;

/** How long one request may take to arrive; only `PUT /api/import` bodies come close. */
const IMPORT_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

const CONTENT_TYPES = {
    '.html': 'text/html;charset=utf-8',
    '.js': 'text/javascript;charset=utf-8',
    '.css': 'text/css;charset=utf-8',
    '.json': 'application/json;charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.ico': 'image/x-icon',
    '.map': 'application/json;charset=utf-8'
};

/**
 * `Cache-Control` for a served file. Vite puts a content hash in every chunk
 * name, so those can be cached forever; everything else (index.html above
 * all) must be revalidated — otherwise a swapped-in web bundle wouldn't be
 * seen until the browser's heuristic cache happened to expire.
 */
function cacheControlFor(filePath: string): string {
    return /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(path.basename(filePath))
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
}

/**
 * Resolves a web-client request to a file, searching the installed bundle,
 * the previous one, then the copy baked into the image (see web-bundle.ts).
 * Exported so it can be tested without standing up a server; the roots are
 * the only injection point it needs.
 */
export function resolveWebClientFile(
    roots: string[],
    pathname: string
): { filePath: string; contentType: string; cacheControl: string } | null {
    for (const root of roots) {
        // path.resolve treats a leading '/' as "discard everything before it",
        // and `..` segments can walk back out past the root either way —
        // neither join() nor resolve() is a sandbox by itself. The actual
        // guard is the prefix check below, against the *resolved* path.
        const candidate = path.resolve(root, `.${pathname}`);
        if (candidate === root || !candidate.startsWith(root + path.sep)) {
            continue;
        }
        try {
            if (!statSync(candidate).isFile()) {
                continue;
            }
        } catch {
            continue;
        }
        return {
            filePath: candidate,
            contentType: CONTENT_TYPES[path.extname(candidate)] ?? 'application/octet-stream',
            cacheControl: cacheControlFor(candidate)
        };
    }

    // SPA fallback: client-side routes like `/user/usr_...` have no matching
    // file on disk, only the bundle's own router (`src/plugins/router.js`,
    // real and unaliased) knows about them.
    for (const root of roots) {
        const index = path.join(root, 'index.html');
        if (existsSync(index)) {
            return {
                filePath: index,
                contentType: CONTENT_TYPES['.html'],
                cacheControl: 'no-cache'
            };
        }
    }
    return null;
}

/**
 * Serves `npm run prod-web`'s output, or a bundle installed later by
 * `web-bundle.ts`, with an SPA fallback to `index.html`.
 *
 * @returns Whether this request was handled
 */
function serveWebClient(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const url = new URL(req.url, 'http://localhost');
    const file = resolveWebClientFile(getWebClientRoots(), url.pathname);
    if (!file) {
        return false;
    }
    res.writeHead(200, {
        'Content-Type': file.contentType,
        'Cache-Control': file.cacheControl
    });
    createReadStream(file.filePath).pipe(res);
    return true;
}

/** Thrown by `readJsonBody` for a body over its limit; answered with 413. */
class BodyTooLargeError extends Error {
    statusCode: any;

    constructor() {
        super('Request body too large');
        this.statusCode = 413;
    }
}

/**
 * A body over `limit` is consumed and thrown away rather than rejected at
 * once: answering before the client has finished writing would close the
 * socket with unread data in flight, and the client then sees the reset
 * instead of the 413. So the body is drained and the promise rejects with
 * `BodyTooLargeError` at its end (or as soon as `Content-Length` says it is
 * oversize, if the client never sends it). Up to a second `limit`'s worth is
 * drained; past that the connection is cut.
 *
 * @returns Parsed JSON body, or `{}` for an empty one
 */
function readJsonBody(req: http.IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        let tooLarge = false;
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > limit) {
            tooLarge = true;
        }
        req.on('data', (chunk) => {
            bytes += chunk.length;
            if (tooLarge) {
                if (bytes > limit * 2) {
                    req.destroy();
                }
                return;
            }
            if (bytes > limit) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                reject(new BodyTooLargeError());
                return;
            }
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch (err) {
                reject(new Error(`Invalid JSON body: ${err.message}`));
            }
        });
        req.on('error', reject);
    });
}

/**
 * Found live: `database.getInstanceJoinHistory()` (and presumably other
 * `database.*` methods) returns a real `Map`, which `JSON.stringify`
 * silently serializes to `{}` (a Map has no own enumerable properties) —
 * the client then threw `TypeError: e is not iterable` trying to loop over
 * it.
 *
 * The first fix here flattened to a bare `[key, value]` array-of-entries,
 * which covers `for (const [k, v] of data)` but is otherwise a silent
 * lossy conversion: any call site written against real `Map`/`Set`
 * semantics — `.values()`, `.get()`, `.has()`, `.size` — gets an `Array`
 * instead and misbehaves without ever throwing. Found live a second time
 * (2026-08-23): `PreviousInstancesInfoDialog.vue`'s table view calls
 * `database.getPlayersFromInstance()` (a `Map`) and does
 * `Array.from(data.values())` expecting `Map#values()` (the row objects) —
 * against the flattened array, `Array#values()` instead yields the
 * `[key, row]` pairs themselves, so every row in the table became a
 * 2-element array with no `created_at`/`time`/`displayName` properties of
 * its own (date column showed `-`, time column showed the literal string
 * `"undefined"`). The chart view calls `getPlayerDetailFromInstance()`,
 * which returns a plain array already, so it was never affected — that
 * split is what made this look like a chart/table-specific bug rather
 * than a general one.
 *
 * Fixed properly this time: tag the substituted value with its real type
 * so the client can reconstruct an actual `Map`/`Set` instead of merely
 * approximating one — every `src/**` call site was written assuming real
 * `Map`/`Set` semantics (that's what it gets in the unmodified upstream
 * desktop build, with no RPC hop in between), so restoring the real type
 * client-side is what actually matches that assumption, generically,
 * instead of patching one more call site the next time this shape of bug
 * resurfaces. See `client-web/shims/rpc-client.ts` and
 * `client-desktop/shims/agent-rpc.ts` for the matching client-side revival.
 * The tagging itself lives in `shared/protocol/codec.ts`, which the clients also use for
 * the arguments they send.
 */
const jsonReplacer = rpcReplacer;

function isRpcPath(url: string | undefined): boolean {
    return new URL(url ?? '/', 'http://localhost').pathname === '/api/rpc';
}

function sendJson(res: http.ServerResponse, status: number, body: any, headers: Record<string, string> = {}) {
    const payload = JSON.stringify(body, jsonReplacer);
    res.writeHead(status, {
        'Content-Type': 'application/json;charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
    });
    res.end(payload);
}

/**
 * @param secure Adds `; Secure` when the listener is HTTPS — safe
 *   to always do in that case (there is no plain-HTTP endpoint on the same
 *   server for the cookie to still need to reach) and strictly better
 *   hygiene than leaving it off.
 */
function sessionCookieHeader(token: string, secure: boolean): string {
    // Without `Max-Age`, this is a browser *session* cookie — deleted the
    // moment the browser process fully closes (not just the tab), which
    // silently undercuts `SESSION_TTL_MS`'s 180-day server-side session:
    // found live, a web client kept getting bounced back to the TOTP prompt
    // after the browser had been closed and reopened, well within that
    // window. `Max-Age` in seconds, matching the token's own server-side
    // expiry exactly, so the two can't drift apart.
    const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
    return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function expiredSessionCookieHeader(secure: boolean): string {
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

/**
 * Shared by every route that mints a session — the bearer routes
 * (`/api/login`, `/api/totp/confirm`, `/api/session/refresh`) and their
 * cookie-only `/api/web/*` mirrors below.
 *
 * @param includeToken Whether the raw token also rides in the
 *   JSON body. `true` for the desktop agent — not same-origin, so it can't
 *   rely on the cookie at all and needs the raw value to send back as
 *   `Authorization: Bearer <token>`. `false` for the browser's `/api/web/*`
 *   routes: the whole point of those is that the token _never_ reaches
 *   browser JS, not even transiently in a fetch() response it immediately
 *   discards — an `HttpOnly` cookie is worthless against XSS if the same
 *   response that sets it also hands the value back in a JS-readable body.
 */
async function sendNewSession(
    handle: import('./db/database.ts').DatabaseHandle,
    res: http.ServerResponse,
    secure: boolean,
    includeToken: boolean
) {
    sendSession(res, await createSession(handle), secure, includeToken);
}

function sendSession(res: http.ServerResponse, token: string, secure: boolean, includeToken: boolean) {
    const body = includeToken ? { ok: true, token } : { ok: true };
    sendJson(res, 200, body, {
        'Set-Cookie': sessionCookieHeader(token, secure)
    });
}

/**
 * Replaces a session on refresh (`refreshSession`): the old session's sockets
 * move to the new one instead of closing, since a browser launch refreshes the
 * cookie every tab shares and closing the other tabs' streams would make each
 * run upstream's full reconnect refresh. A tab that refreshes the same old
 * cookie moments later gets the same new one.
 */
async function sendRefreshedSession(
    handle: import('./db/database.ts').DatabaseHandle,
    res: http.ServerResponse,
    oldToken: string | undefined,
    secure: boolean,
    includeToken: boolean
) {
    const token = await refreshSession(handle, oldToken);
    if (!token) {
        sendJson(res, 401, { ok: false, error: 'Not authenticated' });
        return;
    }
    sendSession(res, token, secure, includeToken);
}

function oidcStateCookie(value, maxAge, secure: boolean) {
    // Lax, not Strict: the callback is a top-level navigation from the
    // provider's own site, which a Strict cookie would not accompany.
    return `${OIDC_STATE_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/api/web/oidc; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function sendOidcError(res: http.ServerResponse, status: number, message: string, headers = {}) {
    const payload = `<!doctype html><meta charset="utf-8"><title>Sign-in failed</title><p>Sign-in failed: ${message.replace(/[<>&"]/g, '')}</p><p><a href="/">Back</a></p>`;
    res.writeHead(status, {
        'Content-Type': 'text/html;charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
    });
    res.end(payload);
}

/**
 * Provider sign-in routes. Returns false for a path it doesn't handle.
 */
async function handleOidcRoute(
    handle: import('./db/database.ts').DatabaseHandle,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    secure: boolean,
    oidc: import('./oidc.ts').OidcConfig,
    url: URL
): Promise<boolean> {
    // Browser: send the user to the provider.
    if (req.method === 'GET' && url.pathname === '/api/web/oidc/start') {
        try {
            const { url: target, state } = await startWebLogin(oidc);
            res.writeHead(302, {
                Location: target,
                'Set-Cookie': oidcStateCookie(state, 600, secure)
            });
            res.end();
        } catch (err) {
            log.error('OIDC start failed', { message: err.message });
            sendOidcError(res, 502, 'could not reach the sign-in provider');
        }
        return true;
    }

    // Browser: back from the provider with a code.
    if (req.method === 'GET' && url.pathname === '/api/web/oidc/callback') {
        const clear = oidcStateCookie('', 0, secure);
        if (url.searchParams.get('error')) {
            sendOidcError(res, 403, 'the provider refused the sign-in', {
                'Set-Cookie': clear
            });
            return true;
        }
        try {
            const cookieState = /(?:^|;\s*)vrcx_oidc_state=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
            const user = await finishWebLogin(oidc, {
                code: url.searchParams.get('code'),
                state: url.searchParams.get('state'),
                cookieState
            });
            log.info('OIDC sign-in', { user: user.username });
            const token = await createSession(handle);
            res.writeHead(302, {
                Location: '/',
                'Set-Cookie': [sessionCookieHeader(token, secure), clear]
            });
            res.end();
        } catch (err) {
            log.warn('OIDC sign-in refused', { message: err.message });
            sendOidcError(
                res,
                err instanceof OidcDenied ? 403 : 400,
                err instanceof OidcDenied ? 'this account is not allowed here' : 'try again',
                { 'Set-Cookie': clear }
            );
        }
        return true;
    }

    // Desktop agent: start a device login; the server talks to the provider.
    if (req.method === 'POST' && url.pathname === '/api/oidc/device/start') {
        try {
            sendJson(res, 200, { ok: true, ...(await startDeviceLogin(oidc)) });
        } catch (err) {
            log.error('OIDC device start failed', { message: err.message });
            sendJson(res, 502, { ok: false, error: err.message });
        }
        return true;
    }

    // Desktop agent: has the user approved it yet?
    if (req.method === 'POST' && url.pathname === '/api/oidc/device/poll') {
        const body = await readJsonBody(req);
        if (typeof body.deviceCode !== 'string' || !body.deviceCode) {
            sendJson(res, 400, { ok: false, error: 'deviceCode is required' });
            return true;
        }
        try {
            const result = await pollDeviceLogin(oidc, body.deviceCode);
            if (result.status !== 'ok') {
                sendJson(res, 200, { ok: true, status: result.status });
                return true;
            }
            log.info('OIDC sign-in (device)', { user: result.username });
            const token = await createSession(handle);
            sendJson(res, 200, { ok: true, status: 'ok', token });
        } catch (err) {
            log.warn('OIDC device sign-in refused', { message: err.message });
            sendJson(res, err instanceof OidcDenied ? 403 : 400, {
                ok: false,
                error: err instanceof OidcDenied ? 'this account is not allowed here' : err.message
            });
        }
        return true;
    }

    return false;
}

/**
 * @param [options] `tls`, when given, must have both `cert` and `key` — the CLI's `serve`
 *   command is what reads the actual PEM files off disk
 *   (`VRCX_SERVER_TLS_CERT`/`VRCX_SERVER_TLS_KEY`, or `--tls-cert`/
 *   `--tls-key`) and validates that a partial pair is a config error, not
 *   something this function silently papers over.
 * @param options.oidc Provider
 *   sign-in (`loadOidcConfig()`); `null`/absent leaves TOTP the only way in.
 * @param options.apiEnabled Opt-in (`VRCX_API_ENABLED`) for
 *   `/api/v1/*` and `/api/keys`; when falsy they 404 like any unknown path.
 * @param options.getCurrentUser Returns the logged-in VRChat
 *   user (from the Pinia store) for `/api/v1/me`; unset/`null` result means
 *   "not logged in" and that route answers 503.
 * @param options.trustProxy Set when a reverse proxy (nginx,
 *   Caddy, …) terminates TLS in front of `serve` and forwards plain HTTP —
 *   the common deployment this project's own docs recommend. Without this,
 *   `serve` has no way to know the browser's actual connection was HTTPS
 *   (its own listener genuinely is plain HTTP in that setup), so it would
 *   never add `; Secure` to the session cookie — silently _wrong_ in the
 *   opposite direction of the usual worry: not "insecure cookie sent over
 *   HTTP", but "cookie missing the one flag that would have caught it if
 *   it ever were". Only honour `X-Forwarded-Proto` when this is explicitly
 *   set — trusting it unconditionally would let anyone who can reach the
 *   listener directly (bypassing the proxy) claim their own plain-HTTP
 *   request was secure. Also makes the Origin check of cookie requests
 *   compare with `X-Forwarded-Proto` and `X-Forwarded-Host`.
 * @param options.onImportStaged Called once a database import
 *   (`PUT /api/import`, db/import.ts) is staged and answered; `serve` shuts
 *   down so the staged file is swapped in on the next start.
 * @param options.ready Resolves once the database is open
 *   and the app is mounted. When given, the listener may start earlier
 *   (`serve` does, so clients connect during the startup database backup
 *   instead of being refused) and every request/upgrade waits for this
 *   promise before touching `handle`. Rejection answers waiting requests
 *   with 503.
 */
export interface HttpServerOptions {
    tls?: { cert: Buffer | string; key: Buffer | string };
    apiEnabled?: boolean;
    getCurrentUser?: () => any;
    getCachedUser?: (id: string) => any;
    fetchUser?: (id: string) => Promise<any>;
    trustProxy?: boolean;
    /** The origin browsers reach this server at; defaults to `VRCX_PUBLIC_ORIGIN`. */
    publicOrigin?: string | null;
    onImportStaged?: () => void;
    onConfigWrite?: (request: any, originClientId: any) => void;
    ready?: Promise<void>;
    /** The sync hub `/api/sync` connects clients to; without one the route is refused like an unknown path. */
    syncHub?: SyncHub;
    /** Whether the server's account is initialised, so sync clients may connect; true when not given. */
    accountReady?: () => boolean;
    /** The server's MAJOR.MINOR, told to a client speaking another protocol. */
    serverVersion?: string;
    /** Whether the server is signed in to VRChat, for `/api/health`. */
    signedIn?: () => boolean;
    oidc?: any;
    [key: string]: any;
}

export async function createHttpServer(
    handle: import('./db/database.ts').DatabaseHandle,
    options: HttpServerOptions = {}
) {
    const ready: Promise<void> | null = options.ready ?? null;
    // Unlike phase 3's original password-auth design, an unconfigured
    // server is allowed to start: /api/totp/setup and /api/totp/confirm
    // are exactly what let the browser itself complete first-run
    // enrollment, and neither route can do anything without a request
    // that either proves possession of the about-to-be-confirmed secret
    // or (per the one-shot refusal both routes already enforce) fails
    // outright once a secret exists. Every *other* route needs a valid
    // session, which is simply unreachable until enrollment finishes.
    const warnIfNoTotp = async () => {
        if (!options.oidc && !(await hasServerTotp(handle))) {
            log.warn(
                'No TOTP secret configured yet — open the web client to finish enrollment, or run `setup-totp` / set VRCX_SERVER_TOTP_SECRET.'
            );
        }
    };
    if (ready !== null) {
        // The database may not be open yet; check once it is.
        ready.then(warnIfNoTotp, () => {});
    } else {
        await warnIfNoTotp();
    }

    const useHttps = Boolean(options.tls);
    const trustProxy = Boolean(options.trustProxy);
    const isSecureRequest = (req: http.IncomingMessage): boolean =>
        useHttps || (trustProxy && req.headers['x-forwarded-proto'] === 'https');
    const publicOrigin = options.publicOrigin !== undefined ? options.publicOrigin : publicOriginFromEnv();
    const originContext = (req: http.IncomingMessage): OriginContext => ({
        secure: isSecureRequest(req),
        trustProxy,
        publicOrigin
    });
    // Request ids and the record of what each one did (`http/rpc-reliability.ts`).
    const reliability = new RpcReliability(handle);
    const eventLoop = new EventLoopDelay();
    eventLoop.start();
    const health = () =>
        collectHealth({
            loop: eventLoop,
            hub: options.syncHub ?? null,
            gateway: () => (handle.sql instanceof Gateway ? handle.sql.stats() : null),
            requestsInFlight: () => reliability.inFlight,
            signedIn: options.signedIn,
            configRepository: handle.configRepository,
            serverVersion: options.serverVersion ?? '0.0'
        });
    // Tells the other clients about a config write; see config-sync.ts.
    const requestOptions = {
        ...options,
        originContext,
        reliability,
        health,
        onConfigWrite: (request, originClientId) => {
            const hub = options.syncHub;
            if (hub) {
                // Every session gets it; the writer drops its own by `by`.
                configMessage(request, originClientId ?? null, handle.configRepository).then(
                    (message) => {
                        if (message !== null) {
                            hub.publish(message);
                        }
                    },
                    (err) => log.warn('Settings change not published', { message: err.message })
                );
            }
            const frame = configChangeFrame(request);
            if (frame === null) {
                return;
            }
            for (const client of streamClients) {
                if (client.readyState === client.OPEN && (!originClientId || client.clientId !== originClientId)) {
                    client.send(frame);
                }
            }
        }
    };
    // Until `ready` resolves, requests are accepted and held. `serve` starts
    // this listener before it opens the database, so a client connecting
    // during the startup backup waits for it instead of getting
    // ECONNREFUSED. Headers are already parsed here; the body stays buffered
    // on the socket, so the client's own timeout is the only limit.
    // Revoked sessions are loaded before anything is let through, so a token
    // revoked before a restart is never accepted after it.
    // The request record's table exists before the first `/api/rpc` call runs.
    const startReliability = () =>
        reliability.start().catch((err) => {
            log.error('Could not set up the request record; recorded RPC calls will fail', {
                message: err instanceof Error ? err.message : String(err)
            });
        });
    const gate: Promise<void> | null =
        ready !== null ? ready.then(() => loadRevokedSessions(handle)).then(startReliability) : null;
    if (gate === null) {
        await loadRevokedSessions(handle);
        await startReliability();
    }
    let shuttingDown = false;
    let gateState: 'pending' | 'ready' | 'failed' = gate !== null ? 'pending' : 'ready';
    if (gate !== null) {
        gate.then(
            () => {
                gateState = 'ready';
            },
            () => {
                gateState = 'failed';
            }
        );
    }
    const dispatch = (req, res) => {
        // The client may have given up while the request was held.
        if (req.destroyed || res.writableEnded) {
            return;
        }
        handleRequest(handle, req, res, isSecureRequest(req), requestOptions).catch((err) => {
            if (err instanceof BodyTooLargeError) {
                log.warn('Request body too large', { path: req.url });
                if (!res.headersSent) {
                    sendJson(res, 413, { ok: false, error: err.message }, { Connection: 'close' });
                }
                return;
            }
            log.error('HTTP request handler error', { message: err.message });
            if (!res.headersSent) {
                sendJson(res, 500, { ok: false, error: 'Internal error' });
            }
        });
    };
    const requestListener = (req, res) => {
        // A held `/api/rpc` call could not be told apart from one that ran, so
        // it is answered at once: the client retries it, knowing nothing ran.
        if ((gateState === 'pending' || shuttingDown) && isRpcPath(req.url)) {
            sendJson(res, 503, { ok: false, code: 'notStarted', error: 'The server is starting or stopping' });
            return;
        }
        if (gateState === 'ready') {
            dispatch(req, res);
        } else if (gateState === 'failed') {
            sendJson(res, 503, { ok: false, error: 'Server failed to start' });
        } else {
            gate.then(
                () => dispatch(req, res),
                () => {
                    if (!res.headersSent && !res.writableEnded) {
                        sendJson(res, 503, { ok: false, error: 'Server failed to start' });
                    }
                }
            );
        }
    };
    const server = useHttps
        ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, requestListener)
        : http.createServer(requestListener);
    // Node's default (5 minutes for the whole request) would cut off a
    // database upload (`PUT /api/import`) on a slow link. Headers still have
    // their own, shorter limit.
    server.requestTimeout = IMPORT_REQUEST_TIMEOUT_MS;
    server.on('close', () => eventLoop.stop());

    const wss = new WebSocketServer({ noServer: true });
    // Sync clients only receive; nothing they may send (pongs, a close) comes near this, so a larger frame is an error.
    const syncWss = new WebSocketServer({ noServer: true, maxPayload: SYNC_MAX_PAYLOAD_BYTES });
    const streamClients: Set<import('ws').WebSocket> = new Set();

    pipelineRelay.on('frame', (data) => {
        for (const client of streamClients) {
            if (client.readyState === client.OPEN) {
                client.send(data);
            }
        }
    });

    // Shaped to look like a real pipeline frame (see group-instance-relay.ts's
    // own header) so it rides the exact same connection/client set as the
    // frames above, rather than needing a second WebSocket.
    //
    // Cached and replayed to each newly-connecting client below: the real
    // poll this relays (src/stores/updateLoop.js) runs on a 5-minute cycle
    // starting the instant `serve` boots — well before the HTTP server even
    // starts listening — so without a replay, any client connecting after
    // that first tick (i.e. every real client) would see an empty Groups
    // sidebar for up to 5 minutes rather than the state the server already
    // has. Found live, not predicted: a fresh browser login landed with
    // `groupInstances.length === 0` despite the server's own poll having
    // already run.
    let lastGroupInstancesFrame = null;
    groupInstanceRelay.on('update', (payload) => {
        // Sync clients load group instances themselves after a rebuild, so only the stream keeps a copy for newcomers.
        options.syncHub?.publish({ t: 'observed', kind: 'groupInstances', items: [payload], by: null });
        lastGroupInstancesFrame = JSON.stringify({
            type: 'vrcx-headless-group-instances',
            content: JSON.stringify(payload)
        });
        for (const client of streamClients) {
            if (client.readyState === client.OPEN) {
                client.send(lastGroupInstancesFrame);
            }
        }
    });

    const dispatchUpgrade = (req, socket, head) => {
        handleUpgrade(req, socket, head).catch((err) => {
            log.error('WS upgrade handler error', { message: err.message });
            try {
                socket.destroy();
            } catch {
                // already closed/closing
            }
        });
    };
    server.on('upgrade', (req, socket, head) => {
        if (gateState === 'ready') {
            dispatchUpgrade(req, socket, head);
            return;
        }
        if (gateState === 'failed') {
            socket.destroy();
            return;
        }
        // Pause the raw socket so the handshake bytes stay put until the
        // database is open; `ws` then completes it exactly as usual.
        socket.pause();
        gate.then(
            () => {
                if (socket.destroyed) {
                    return;
                }
                socket.resume();
                dispatchUpgrade(req, socket, head);
            },
            () => socket.destroy()
        );
    });

    async function handleUpgrade(req: http.IncomingMessage, socket: import('node:net').Socket, head: Buffer) {
        const url = new URL(req.url, 'http://localhost');
        // src/services/websocket.js (unmodified) always builds its URL as
        // `${AppDebug.websocketDomain}/?auth=${token}` — an extra '/' the
        // client-web/bootstrap.ts override can't avoid adding, since it
        // only controls websocketDomain, not the concatenation. So the
        // real request path is '/api/stream/', not '/api/stream'.
        if (url.pathname === SYNC_PATH && options.syncHub) {
            await handleSyncUpgrade(req, socket, head, {
                handle,
                wss: syncWss,
                hub: options.syncHub,
                originContext: originContext(req),
                accountReady: options.accountReady ?? (() => true),
                serverVersion: options.serverVersion ?? '0.0'
            });
            return;
        }
        const isStream = url.pathname === '/api/stream' || url.pathname === '/api/stream/';
        const isAgent = url.pathname === '/api/agent';
        if (!isStream && !isAgent) {
            socket.destroy();
            return;
        }
        const refused = refuseCookieRequest(req, originContext(req));
        if (refused) {
            log.warn('Cross-origin socket refused', { path: url.pathname, reason: refused });
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }
        // The desktop agent (phase 5) isn't same-origin, so it authenticates
        // with `Authorization: Bearer <token>` instead of the cookie the
        // browser client relies on — readSessionToken accepts either.
        const claims = await readSessionClaims(handle, readSessionToken(req));
        if (!claims) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            // The session this socket lives and dies with; see the listeners below.
            ws.sessionJti = claims.jti;
            ws.sessionExp = claims.exp;
            if (isAgent) {
                desktopAgent.attach(ws);
                return;
            }
            ws.clientId = normalizeClientId(url.searchParams.get('client'));
            // Unheard, a protocol error from a client would end the server.
            ws.on('error', (err) => {
                log.warn('Stream client socket error; dropping it', { message: err.message });
                ws.terminate();
            });
            streamClients.add(ws);
            ws.on('close', () => streamClients.delete(ws));
            if (lastGroupInstancesFrame !== null) {
                ws.send(lastGroupInstancesFrame);
            }
        });
    }

    /**
     * Closes every upgraded socket (stream clients and the desktop agent).
     * `server.close()` never ends these: Node detaches an upgraded socket from
     * the HTTP server, so `closeAllConnections()` can't reach them either.
     *
     * @param [force] Terminate instead of sending a close frame
     */
    /** Closes the sockets of a session that has ended, so they stop receiving its data. */
    const closeSessionSockets = (matches: (client: import('ws').WebSocket) => boolean) => {
        for (const client of wss.clients) {
            if (matches(client)) {
                client.close(SESSION_ENDED_CLOSE_CODE, 'Session ended');
            }
        }
    };
    const stopRevokedListener = onSessionRevoked((jti) => {
        closeSessionSockets((client) => client.sessionJti === jti);
        options.syncHub?.closeWhere((session) => jtiOf(session) === jti, SESSION_ENDED_CLOSE_CODE, 'Session ended');
    });
    const stopReplacedListener = onSessionReplaced((oldJti, next) => {
        for (const client of [...wss.clients, ...syncWss.clients]) {
            if (client.sessionJti === oldJti) {
                client.sessionJti = next.jti;
                client.sessionExp = next.exp;
            }
        }
    });
    // One sweep rather than a timer per socket: a 180-day session is beyond
    // setTimeout's range.
    const expirySweep = setInterval(() => {
        const now = Date.now();
        closeSessionSockets((client) => typeof client.sessionExp === 'number' && client.sessionExp <= now);
        options.syncHub?.closeWhere(
            (session) => {
                const exp = (session.socket as any).sessionExp;
                return typeof exp === 'number' && exp <= now;
            },
            SESSION_ENDED_CLOSE_CODE,
            'Session ended'
        );
    }, SESSION_EXPIRY_SWEEP_MS);
    expirySweep.unref();

    const closeSockets = (force: boolean = false) => {
        clearInterval(expirySweep);
        stopRevokedListener();
        stopReplacedListener();
        if (force) {
            for (const client of syncWss.clients) {
                client.terminate();
            }
        } else {
            // A sync client reconnects with back-off and resumes or rebuilds; 4003 says why it was closed.
            options.syncHub?.closeAll(CLOSE_CODES.shuttingDown, 'Server shutting down');
        }
        for (const client of wss.clients) {
            if (force) {
                client.terminate();
            } else {
                // 1012 (Service Restart), not 1001: upstream's
                // `src/services/websocket.js` reads 1000/1001 as a clean close
                // and then skips its catch-up refresh on reconnect, so a
                // client kept the friend state it had before the server went
                // away and missed whatever changed meanwhile.
                client.close(1012, 'Server restarting');
            }
        }
    };

    return {
        server,
        streamClientCount: () => streamClients.size,
        syncClientCount: () => options.syncHub?.stats().sessions ?? 0,
        closeSockets,
        /** From now on `/api/rpc` answers `notStarted`; called before the sockets close. */
        beginShutdown: () => {
            shuttingDown = true;
            reliability.stop();
            eventLoop.stop();
        },
        /** What `/api/health` answers. */
        health,
        /** The figures for the once-a-minute log line; each call starts the next line's longest block afresh. */
        healthLogFields: async () => {
            const figures = await health();
            return healthLogFields(figures, eventLoop.takeMaxSinceLastLog());
        },
        useHttps
    };
}

async function handleRequest(
    handle: import('./db/database.ts').DatabaseHandle,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    secure: boolean,
    options: HttpServerOptions = {}
) {
    const url = new URL(req.url, 'http://localhost');
    const oidc = options.oidc ?? null;

    // A browser's state-changing cookie request must come from this server's
    // own pages, as JSON (request-origin.ts). Bearer requests are exempt.
    if (url.pathname.startsWith('/api/') && options.originContext) {
        const refused = refuseCookieRequest(req, options.originContext(req));
        if (refused) {
            log.warn('Cross-origin request refused', { path: url.pathname, reason: refused });
            sendJson(res, 403, { ok: false, error: 'Cross-origin request refused' });
            return;
        }
    }

    // Provider sign-in (see ./oidc.ts). Its routes answer 404 unless
    // `VRCX_OIDC_*` is configured, like the API routes do without
    // VRCX_API_ENABLED. When it is, it *replaces* TOTP: the code-based
    // routes are gone, so the provider is the only way in (take VRCX_OIDC_*
    // out of the environment to get TOTP back, e.g. if the provider is down).
    if (url.pathname === '/api/oidc/config' && req.method === 'GET') {
        sendJson(res, 200, {
            ok: true,
            enabled: Boolean(oidc),
            totp: !oidc,
            ...(oidc ? { name: oidc.name } : {})
        });
        return;
    }
    if (oidc && TOTP_ROUTES.has(url.pathname)) {
        // /api/totp/setup's 403 is how both clients already read "nothing to
        // enroll, just log in".
        sendJson(res, url.pathname === '/api/totp/setup' ? 403 : 404, {
            ok: false,
            error: 'Code sign-in is off: this server uses an identity provider'
        });
        return;
    }
    if (url.pathname.startsWith('/api/oidc/') || url.pathname.startsWith('/api/web/oidc/')) {
        if (!oidc) {
            sendJson(res, 404, { ok: false, error: 'Not found' });
            return;
        }
        if (await handleOidcRoute(handle, req, res, secure, oidc, url)) {
            return;
        }
    }

    // API-key-authenticated, read-only surface for external consumers; see
    // public-api.ts. Handled first so a key can never reach a session route.
    const publicResult = await handlePublicApi(handle, req, url, options);
    if (publicResult) {
        sendJson(res, publicResult.status, publicResult.body);
        return;
    }

    // Fork-only key-management UI (api-keys-page.ts). The page holds no data;
    // it calls the session-authenticated /api/keys routes below with the
    // browser's cookie, so it only works from a logged-in web client session.
    if (options.apiEnabled && req.method === 'GET' && url.pathname === '/admin/api-keys') {
        res.writeHead(200, API_KEYS_PAGE.headers);
        res.end(API_KEYS_PAGE.html);
        return;
    }

    // API key management. Session-authenticated (TOTP login), not key-
    // authenticated: a key must never be able to mint or list keys. Lives
    // here rather than in the CLI because `serve` holds the database write
    // lock, so a separate process can't write while it's running.
    if (options.apiEnabled && (url.pathname === '/api/keys' || url.pathname.startsWith('/api/keys/'))) {
        if (!(await validateSession(handle, readSessionToken(req)))) {
            sendJson(res, 401, { ok: false, error: 'Not authenticated' });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/keys') {
            sendJson(res, 200, {
                ok: true,
                keys: await listApiKeys(handle),
                scopes: SCOPES
            });
            return;
        }
        if (req.method === 'POST' && url.pathname === '/api/keys') {
            const body = await readJsonBody(req);
            try {
                const { key, record } = await createApiKey(handle, body);
                sendJson(res, 201, { ok: true, key, record });
            } catch (err) {
                sendJson(res, 400, { ok: false, error: err.message });
            }
            return;
        }
        if (req.method === 'DELETE' && url.pathname.startsWith('/api/keys/')) {
            const removed = await revokeApiKey(handle, decodeURIComponent(url.pathname.slice('/api/keys/'.length)));
            sendJson(res, removed ? 200 : 404, { ok: removed });
            return;
        }
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
    }

    if (req.method === 'POST' && url.pathname === '/api/login') {
        const body = await readJsonBody(req);
        if (typeof body.code !== 'string' || !body.code) {
            sendJson(res, 400, { ok: false, error: 'code is required' });
            return;
        }
        if (!(await checkTotpCode(handle, body.code))) {
            sendJson(res, 401, { ok: false, error: 'Invalid code' });
            return;
        }
        await sendNewSession(handle, res, secure, true);
        return;
    }

    // Cookie-only mirror of /api/login, for the browser client
    // (client-web/bootstrap.ts) — identical check, but the response never
    // carries the raw token (see sendNewSession's own doc comment). The
    // desktop agent keeps using the bearer route above; it isn't
    // same-origin, so an HttpOnly cookie wouldn't help it anyway.
    if (req.method === 'POST' && url.pathname === '/api/web/login') {
        const body = await readJsonBody(req);
        if (typeof body.code !== 'string' || !body.code) {
            sendJson(res, 400, { ok: false, error: 'code is required' });
            return;
        }
        if (!(await checkTotpCode(handle, body.code))) {
            sendJson(res, 401, { ok: false, error: 'Invalid code' });
            return;
        }
        await sendNewSession(handle, res, secure, false);
        return;
    }

    // Lets the client itself drive first-run TOTP enrollment (QR code +
    // confirm code, rather than requiring the setup-totp CLI command):
    // setup generates a secret without persisting it, confirm verifies a
    // code against it and only then saves it. Deliberately one-shot —
    // once a secret exists, both routes refuse unconditionally, with no
    // authenticated-rotation escape hatch. Rotating is `setup-totp`-only
    // (shell access to the box), so the browser never has an opportunity
    // to show the secret/QR again after the first successful enrollment.
    if (req.method === 'POST' && url.pathname === '/api/totp/setup') {
        if (await hasServerTotp(handle)) {
            sendJson(res, 403, {
                ok: false,
                error: 'Already configured — use the setup-totp CLI command to rotate'
            });
            return;
        }
        const secret = generateTotpSecret();
        sendJson(res, 200, {
            ok: true,
            secret,
            uri: totpProvisioningUri(secret, 'serve')
        });
        return;
    }

    if (req.method === 'POST' && url.pathname === '/api/totp/confirm') {
        if (await hasServerTotp(handle)) {
            sendJson(res, 403, {
                ok: false,
                error: 'Already configured — use the setup-totp CLI command to rotate'
            });
            return;
        }
        const body = await readJsonBody(req);
        if (typeof body.secret !== 'string' || !body.secret) {
            sendJson(res, 400, { ok: false, error: 'secret is required' });
            return;
        }
        if (!verifyTotpCode(body.secret, body.code)) {
            sendJson(res, 400, { ok: false, error: 'Invalid code' });
            return;
        }
        await setServerTotp(handle, body.secret);
        await sendNewSession(handle, res, secure, true);
        return;
    }

    // Cookie-only mirror of /api/totp/confirm — see /api/web/login above.
    if (req.method === 'POST' && url.pathname === '/api/web/totp/confirm') {
        if (await hasServerTotp(handle)) {
            sendJson(res, 403, {
                ok: false,
                error: 'Already configured — use the setup-totp CLI command to rotate'
            });
            return;
        }
        const body = await readJsonBody(req);
        if (typeof body.secret !== 'string' || !body.secret) {
            sendJson(res, 400, { ok: false, error: 'secret is required' });
            return;
        }
        if (!verifyTotpCode(body.secret, body.code)) {
            sendJson(res, 400, { ok: false, error: 'Invalid code' });
            return;
        }
        await setServerTotp(handle, body.secret);
        await sendNewSession(handle, res, secure, false);
        return;
    }

    // Rotates a still-valid session into a fresh one with a full new
    // `SESSION_TTL_MS` expiry (`server/src/http-auth.ts`) — both clients
    // call this on every launch instead of a read-only validity probe, so
    // "reopen within the window" slides the window forward indefinitely
    // rather than counting down from the original login. The old token is
    // revoked immediately (`refreshSession`) so a launch doesn't leave a
    // trail of still-valid tokens behind it; its sockets move to the new one.
    // Bearer only: it returns the token in its body, so a browser must not be
    // able to trade its cookie for one. The browser uses the route below.
    if (req.method === 'POST' && url.pathname === '/api/session/refresh') {
        await sendRefreshedSession(handle, res, readBearerToken(req), secure, true);
        return;
    }

    // Cookie-only mirror of /api/session/refresh — see /api/web/login
    // above. This is the one both clients actually hit on every single
    // launch (§8/§10 "Session tokens survive a serve restart"), so it's
    // the route where never handing the token back to browser JS matters
    // most: it's the one moment an attacker with persistent XSS could
    // reliably wait for and steal from, with no user interaction needed.
    if (req.method === 'POST' && url.pathname === '/api/web/session/refresh') {
        await sendRefreshedSession(handle, res, readSessionToken(req), secure, false);
        return;
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
        await destroySession(handle, readSessionToken(req));
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': expiredSessionCookieHeader(secure) });
        return;
    }

    // The desktop client's one-time "switch to headless" transfer of its local
    // database (db/import.ts). Streamed, so it bypasses readJsonBody's limits.
    // Bearer only, as the desktop sends it: a web page must not be able to
    // replace the server's database.
    if (req.method === 'PUT' && url.pathname === '/api/import') {
        if (!(await validateSession(handle, readBearerToken(req)))) {
            sendJson(res, 401, { ok: false, error: 'Not authenticated' });
            return;
        }
        try {
            const sha = req.headers['x-vrcx-sha256'];
            const staged = await receiveImport(req, handle.databasePath, {
                expectedSha256: typeof sha === 'string' ? sha : undefined
            });
            const restarting = typeof options.onImportStaged === 'function';
            sendJson(res, 200, { ok: true, ...staged, restarting });
            if (restarting) {
                // After the response is out, so the client sees the success.
                res.once('close', () => options.onImportStaged());
            }
        } catch (err) {
            if (!(err instanceof ImportError)) {
                throw err;
            }
            log.warn('Database import rejected', { message: err.message });
            sendJson(res, err.status, { ok: false, error: err.message }, { Connection: 'close' });
            // The rest of a rejected upload is not worth reading.
            res.once('finish', () => req.destroy());
        }
        return;
    }

    if (req.method === 'POST' && url.pathname === '/api/rpc') {
        if (!(await validateSession(handle, readSessionToken(req)))) {
            sendJson(res, 401, { ok: false, error: 'Not authenticated' });
            return;
        }
        const body = await readJsonBody(req, MAX_RPC_BODY_BYTES);
        const clientId = normalizeClientId(req.headers['x-vrcx-client']);
        const reliability: RpcReliability = options.reliability ?? new RpcReliability(handle);
        const {
            httpStatus,
            body: reply,
            ran
        } = await runAsRpcClient(clientId, () => reliability.handle(body, req.headers['x-vrcx-request'], options));
        // A repeat answered from the record changed nothing to tell anyone about.
        if (ran && reply.ok) {
            options.onConfigWrite?.(body, clientId);
        }
        sendJson(res, httpStatus, reply);
        return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
        if (!(await validateSession(handle, readSessionToken(req)))) {
            sendJson(res, 401, { ok: false, error: 'Not authenticated' });
            return;
        }
        const health = options.health ?? (() => collectHealth({ loop: new EventLoopDelay(), serverVersion: '0.0' }));
        sendJson(res, 200, { ok: true, result: await health() });
        return;
    }

    // Client-facing surface for update-check.ts — see CLAUDE.md's "Server/
    // Docker versioning" for what "a matching fork release" means. Best-
    // effort (checkForUpdateSafe, not checkForUpdate): a GitHub API hiccup
    // shouldn't turn into an error toast for every connected client just
    // because the update banner couldn't refresh this time.
    if (req.method === 'GET' && url.pathname === '/api/update-check') {
        if (!(await validateSession(handle, readSessionToken(req)))) {
            sendJson(res, 401, { ok: false, error: 'Not authenticated' });
            return;
        }
        const result = await checkForUpdateSafe();
        sendJson(res, 200, { ok: true, result });
        return;
    }

    // Deliberately unauthenticated, unlike /api/rpc's `update` target — the
    // desktop client's main process (src-electron/main.js) needs this
    // *before* it has (or even attempts) a session, so it can update itself
    // to match this server before ever loading the real app or prompting
    // for auth. Nothing sensitive here: just this server's own version and
    // GitHub's already-public release metadata for that exact tag.
    if (req.method === 'GET' && url.pathname === '/api/update-info') {
        try {
            const info = await getUpdateInfo();
            // Fire and forget: every desktop client launch/server switch hits
            // this route, which is the event the web-bundle updater runs on
            // (there is no timer). The lookup above is cached for 30 minutes,
            // so a "nothing newer" answer costs no extra GitHub API call.
            void checkForWebBundleUpdate().catch((err) => {
                log.warn('Web client bundle update failed', {
                    message: err instanceof Error ? err.message : String(err)
                });
            });
            sendJson(res, 200, { ...info, webClient: readServedWebBundle() });
        } catch (err) {
            // e.g. an invalid VRCX_UPDATE_REPO / saved repo — report it,
            // don't silently check somewhere else.
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    // Everything under /api/* is handled above; anything else is a request
    // for the built web client (or a 404 if it was never built — `serve`
    // still works API-only, e.g. a container that only needs the RPC/stream
    // surface, no bundled client).
    if (req.method === 'GET' && !url.pathname.startsWith('/api/') && serveWebClient(req, res)) {
        return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
}
