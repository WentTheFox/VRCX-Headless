/**
 * A client that speaks the server's protocol directly: TOTP login, RPC, the
 * client stream. Scenarios drive it where they need exact control over what
 * is sent, such as a reply dropped on purpose.
 *
 * Every request and socket upgrade carries what a browser sends from a page
 * the server served: the session cookie, `Origin` equal to the server's
 * origin and `Sec-Fetch-Site: same-origin`. The server refuses a cookie
 * request with neither header. These are fixed on purpose: a scenario that
 * checks a foreign-origin or header-less request builds that request itself,
 * so a default here can never hide a refusal.
 */
import http from 'node:http';

import { WebSocket } from 'ws';

import { decodeRpcValue, rpcReplacer } from '../../../shared/protocol/codec.ts';
import { PROTOCOL } from '../../../shared/protocol/version.ts';
import { generateTotpCode } from '../../src/totp.ts';

export type RpcTarget =
    | 'db'
    | 'config'
    | 'webapi'
    | 'usercache'
    | 'entitycache'
    | 'update'
    | 'apikeys'
    | 'request'
    | 'tempAutoAccept';

/**
 * How a scripted step reports that it needs a feature the server has not
 * built yet, rather than a failure of what is built.
 */
export class NotBuiltYet extends Error {
    constructor(what: string) {
        super(`Not built yet: ${what}`);
        this.name = 'NotBuiltYet';
    }
}

/**
 * Sync message types the server has no publisher for yet. A wait for one
 * that times out is a feature not built; take a type out when the server
 * starts sending it.
 */
export const UNSENT_SYNC_TYPES = new Set(['row', 'changed', 'notification', 'notice']);

/**
 * Observations the server does not publish yet, each with how to recognise
 * one. A wait for one of these that times out with none of its kind received
 * is a feature not built. Empty: the server publishes every kind it observes,
 * and tags its own catch-up.
 */
export const UNSENT_OBSERVATIONS = new Map<string, (message: SyncMessage) => boolean>();

/** The sync channel's protocol number a scripted client asks for. */
export const SYNC_PROTOCOL = PROTOCOL;

/** A message on the sync channel: one JSON object with its type in `t`. */
export type SyncMessage = { t: string; seq?: number; [field: string]: any };

export type SyncStream = {
    /** The connection's first message. */
    hello: SyncMessage;
    /** Every message received, the `hello` first. */
    messages: SyncMessage[];
    socket: WebSocket;
    /** Resolves with the close code once the server closes the connection. */
    closed: Promise<number>;
    waitForMessage: (
        t: string,
        predicate?: (message: SyncMessage) => boolean,
        timeoutMs?: number
    ) => Promise<SyncMessage>;
    /** Waits for an `observed` message; `what` names it in {@link UNSENT_OBSERVATIONS}. */
    waitForObserved: (
        what: string,
        predicate: (message: SyncMessage) => boolean,
        timeoutMs?: number
    ) => Promise<SyncMessage>;
    close: () => Promise<void>;
};

export type HarnessServer = { origin: string; totpSecret: string };

export type HttpReply = { status: number; headers: http.IncomingHttpHeaders; body: string };

export type SyncConnection = {
    /** Every frame received, parsed, in order. */
    frames: any[];
    socket: WebSocket;
    /** The close code and reason, once the socket has closed. */
    closed: Promise<{ code: number; reason: string }>;
    waitForFrame: (predicate: (frame: any) => boolean, timeoutMs?: number) => Promise<any>;
    /** Closes the socket by itself once `n` more frames have arrived, as a dropped connection would. */
    dropAfter: (n: number) => void;
    /** Stops reading from the socket, so the server's send buffer fills. */
    stopReading: () => void;
    resumeReading: () => void;
    /** Whether a heartbeat has arrived. */
    hbSeen: () => boolean;
    /** The `seq` of every replicated message received, in order. */
    seqs: () => number[];
    close: () => Promise<void>;
};

export type SyncConnectOptions = { protocol?: number; client?: string; epoch?: string; after?: number };

export type ScriptedClient = {
    origin: string;
    clientId: string;
    /** The `vrcx_session` cookie, as sent in a `Cookie` header. */
    cookie: string;
    /** A request with the browser's same-origin headers and the session cookie. */
    request: (method: string, path: string, body?: unknown) => Promise<HttpReply>;
    /**
     * One RPC call. `requestId` is sent as `X-Vrcx-Request`, the id a retry repeats. With `dropReply` the server does
     * the work but the reply is lost, and the call resolves undefined.
     */
    rpc: (
        target: RpcTarget,
        method: string,
        args?: unknown[],
        options?: { dropReply?: boolean; requestId?: string; base?: number }
    ) => Promise<any>;
    /** The server's record of a request id: `request.status`, with how long the caller has held the id. */
    requestStatus: (requestId: string, heldForMs?: number) => Promise<any>;
    /** `GET /api/health`; throws unless the server answers it. */
    health: () => Promise<any>;
    /**
     * Connects to the sync channel, resuming after `after` in `epoch` when given, and resolves with its `hello`.
     * Throws until the server has a sync channel.
     */
    sync: (options?: { epoch?: string; after?: number; protocol?: number }) => Promise<SyncStream>;
    /**
     * One RPC attempt carrying `X-Vrcx-Request`, as the link sends it; the
     * HTTP status and the reply as sent, or null with `dropReply`.
     */
    rpcAttempt: (
        target: RpcTarget | 'request',
        method: string,
        args: unknown[],
        requestId: string,
        options?: { dropReply?: boolean }
    ) => Promise<{ status: number; body: any } | null>;
    /**
     * Opens `/api/sync`. Rejects with the HTTP status when the upgrade is
     * refused (`Sync upgrade refused: 503`).
     */
    connectSync: (options?: SyncConnectOptions) => Promise<SyncConnection>;
    close: () => Promise<void>;
};

/** Polls `predicate` until it holds; rejects after `timeoutMs`. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await predicate()) {
            return;
        }
        if (Date.now() > deadline) {
            throw new Error(`Condition not met within ${timeoutMs} ms`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

function sameOriginHeaders(origin: string, cookie: string | null): Record<string, string> {
    return {
        Origin: origin,
        'Sec-Fetch-Site': 'same-origin',
        ...(cookie ? { Cookie: cookie } : {})
    };
}

type SendOptions = { headers: Record<string, string>; body?: string; dropReply?: boolean };

/**
 * One HTTP request. With `dropReply`, the connection is cut as soon as the
 * request is written, so the server does the work but the reply is lost.
 */
function send(url: URL, method: string, { headers, body, dropReply }: SendOptions): Promise<HttpReply | null> {
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method,
            headers: {
                ...headers,
                ...(body === undefined
                    ? {}
                    : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) })
            }
        });
        if (dropReply) {
            req.once('finish', () => {
                req.destroy();
                resolve(null);
            });
            req.once('error', () => {});
        } else {
            req.once('error', reject);
            req.once('response', (res) => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => (text += chunk));
                res.once('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
            });
        }
        req.end(body);
    });
}

/**
 * A request with exactly the headers given and nothing added: for a scenario that checks what the server refuses,
 * such as a foreign `Origin` or a bearer token.
 */
export async function rawRequest(
    origin: string,
    method: string,
    path: string,
    { headers = {}, body }: { headers?: Record<string, string>; body?: unknown } = {}
): Promise<HttpReply> {
    return send(new URL(path, origin), method, {
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

function parseFrame(data: unknown): unknown {
    const text = String(data);
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/**
 * Logs in with a fresh TOTP code and keeps the session cookie.
 *
 * @param [options] `clientId` names this client to the server, as a page's `X-Vrcx-Client` does
 */
export async function connect(
    server: HarnessServer,
    { clientId = `scripted-${Math.random().toString(36).slice(2, 10)}` }: { clientId?: string } = {}
): Promise<ScriptedClient> {
    const { origin } = server;
    const login = await send(new URL('/api/web/login', origin), 'POST', {
        headers: sameOriginHeaders(origin, null),
        body: JSON.stringify({ code: generateTotpCode(server.totpSecret) })
    });
    const setCookie = [login.headers['set-cookie'] ?? []].flat();
    const session = setCookie.map((value) => value.split(';')[0]).find((pair) => pair.startsWith('vrcx_session='));
    if (login.status !== 200 || !session) {
        throw new Error(`Login refused: ${login.status} ${login.body}`);
    }
    const cookie = session;
    const syncs = new Set<SyncConnection | SyncStream>();

    const request = async (method: string, path: string, body?: unknown) =>
        send(new URL(path, origin), method, {
            headers: sameOriginHeaders(origin, cookie),
            body: body === undefined ? undefined : JSON.stringify(body)
        });

    const rpc: ScriptedClient['rpc'] = async (
        target,
        method,
        args = [],
        { dropReply = false, requestId, base } = {}
    ) => {
        const reply = await send(new URL('/api/rpc', origin), 'POST', {
            headers: {
                ...sameOriginHeaders(origin, cookie),
                'X-Vrcx-Client': clientId,
                ...(requestId ? { 'X-Vrcx-Request': requestId } : {})
            },
            body: JSON.stringify({ target, method, args, ...(base === undefined ? {} : { base }) }, rpcReplacer),
            dropReply
        });
        if (reply === null) {
            return undefined;
        }
        const parsed = JSON.parse(reply.body || '{}');
        if (reply.status !== 200 || !parsed.ok) {
            const code = parsed.code ? ` (${parsed.code})` : '';
            throw Object.assign(
                new Error(`RPC ${target}.${method} failed${code}: ${reply.status} ${parsed.error ?? reply.body}`),
                { code: parsed.code, current: parsed.current }
            );
        }
        return decodeRpcValue(parsed.result);
    };

    return {
        origin,
        clientId,
        cookie,
        request,
        rpc,
        requestStatus(requestId, heldForMs = 0) {
            return rpc('request', 'status', [requestId, heldForMs]);
        },
        async health() {
            const reply = await request('GET', '/api/health');
            if (reply.status !== 200) {
                throw new Error(`GET /api/health answered ${reply.status}: ${reply.body.slice(0, 200)}`);
            }
            return JSON.parse(reply.body).result;
        },
        async sync({ epoch, after, protocol = SYNC_PROTOCOL } = {}) {
            const url = new URL('/api/sync', origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.set('protocol', String(protocol));
            url.searchParams.set('client', clientId);
            if (epoch !== undefined) {
                url.searchParams.set('epoch', epoch);
                url.searchParams.set('after', String(after ?? 0));
            }
            const socket = new WebSocket(url, { headers: sameOriginHeaders(origin, cookie) });
            const messages: SyncMessage[] = [];
            const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
            const first = new Promise<SyncMessage>((resolve, reject) => {
                socket.on('message', (data) => {
                    const message = parseFrame(data) as SyncMessage;
                    messages.push(message);
                    if (messages.length === 1) {
                        resolve(message);
                    }
                });
                socket.once('unexpected-response', (req, res) => {
                    req.destroy();
                    reject(new Error(`Sync channel upgrade refused: ${res.statusCode}`));
                });
                // A server with no such route cuts the upgrade without an answer.
                socket.once('error', (err) =>
                    reject(new Error(`Sync channel upgrade cut without an answer: ${err.message}`, { cause: err }))
                );
                void closed.then((code) => reject(new Error(`Sync channel closed before hello: ${code}`)));
            });
            const hello = await first;
            if (hello?.t !== 'hello') {
                socket.terminate();
                throw new Error(`The sync channel's first message is not hello: ${JSON.stringify(hello)}`);
            }
            const handle: SyncStream = {
                hello,
                messages,
                socket,
                closed,
                async waitForMessage(t, predicate = () => true, timeoutMs = 10_000) {
                    let found: SyncMessage | undefined;
                    try {
                        await waitFor(() => {
                            found = messages.find((message) => message?.t === t && predicate(message));
                            return found !== undefined;
                        }, timeoutMs);
                    } catch (err) {
                        if (UNSENT_SYNC_TYPES.has(t)) {
                            throw new NotBuiltYet(`the server does not send \`${t}\` messages`);
                        }
                        throw err;
                    }
                    return found;
                },
                async waitForObserved(what, predicate, timeoutMs = 10_000) {
                    try {
                        return await handle.waitForMessage('observed', predicate, timeoutMs);
                    } catch (err) {
                        // Only when none of the kind came at all: one that came but did not match is a real failure.
                        const ofKind = UNSENT_OBSERVATIONS.get(what);
                        if (ofKind && !messages.some((message) => message?.t === 'observed' && ofKind(message))) {
                            throw new NotBuiltYet(`the server does not publish \`${what}\` observations`);
                        }
                        throw err;
                    }
                },
                close: () =>
                    new Promise<void>((resolve) => {
                        syncs.delete(handle);
                        if (socket.readyState === WebSocket.CLOSED) {
                            resolve();
                            return;
                        }
                        socket.once('close', () => resolve());
                        socket.close();
                    })
            };
            syncs.add(handle);
            return handle;
        },
        async rpcAttempt(target, method, args, requestId, { dropReply = false } = {}) {
            const reply = await send(new URL('/api/rpc', origin), 'POST', {
                headers: {
                    ...sameOriginHeaders(origin, cookie),
                    'X-Vrcx-Client': clientId,
                    'X-Vrcx-Request': requestId
                },
                body: JSON.stringify({ target, method, args }, rpcReplacer),
                dropReply
            });
            return reply === null ? null : { status: reply.status, body: JSON.parse(reply.body || '{}') };
        },
        async connectSync({ protocol = SYNC_PROTOCOL, client = clientId, epoch, after } = {}) {
            const url = new URL('/api/sync', origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.set('protocol', String(protocol));
            url.searchParams.set('client', client);
            if (epoch !== undefined) url.searchParams.set('epoch', epoch);
            if (after !== undefined) url.searchParams.set('after', String(after));
            const socket = new WebSocket(url, { headers: sameOriginHeaders(origin, cookie) });
            const frames: any[] = [];
            let dropIn: number | null = null;
            const closed = new Promise<{ code: number; reason: string }>((resolve) => {
                socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
            });
            socket.on('message', (data) => {
                frames.push(parseFrame(data));
                if (dropIn !== null && --dropIn <= 0) {
                    dropIn = null;
                    socket.terminate();
                }
            });
            await new Promise<void>((resolve, reject) => {
                socket.once('open', () => resolve());
                socket.once('unexpected-response', (_req, res) =>
                    reject(new Error(`Sync upgrade refused: ${res.statusCode}`))
                );
                socket.once('error', reject);
            });
            const handle: SyncConnection = {
                frames,
                socket,
                closed,
                async waitForFrame(predicate, timeoutMs = 10_000) {
                    let found: unknown;
                    await waitFor(() => {
                        found = frames.find(predicate);
                        return found !== undefined;
                    }, timeoutMs);
                    return found;
                },
                dropAfter(n) {
                    dropIn = n;
                },
                stopReading() {
                    (socket as any)._socket?.pause();
                },
                resumeReading() {
                    (socket as any)._socket?.resume();
                },
                hbSeen: () => frames.some((frame) => frame?.t === 'hb'),
                seqs: () =>
                    frames
                        .filter((frame) => typeof frame?.seq === 'number' && frame.t !== 'hb' && frame.t !== 'hello')
                        .map((frame) => frame.seq),
                close: () =>
                    new Promise<void>((resolve) => {
                        syncs.delete(handle);
                        if (socket.readyState === WebSocket.CLOSED) {
                            resolve();
                            return;
                        }
                        socket.once('close', () => resolve());
                        socket.close();
                    })
            };
            syncs.add(handle);
            return handle;
        },
        async close() {
            await Promise.all([...syncs].map((sync) => sync.close()));
        }
    };
}
