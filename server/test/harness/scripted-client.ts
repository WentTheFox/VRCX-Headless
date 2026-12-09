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
import { generateTotpCode } from '../../src/totp.ts';

export type RpcTarget = 'db' | 'config' | 'webapi' | 'usercache' | 'entitycache';

export type HarnessServer = { origin: string; totpSecret: string };

export type HttpReply = { status: number; headers: http.IncomingHttpHeaders; body: string };

export type ClientStream = {
    /** Frames received so far, parsed as JSON where they are JSON. */
    frames: unknown[];
    socket: WebSocket;
    waitForFrame: (predicate: (frame: any) => boolean, timeoutMs?: number) => Promise<any>;
    close: () => Promise<void>;
};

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
    rpc: (target: RpcTarget, method: string, args?: unknown[], options?: { dropReply?: boolean }) => Promise<any>;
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
    stream: () => Promise<ClientStream>;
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
    const streams = new Set<ClientStream>();
    const syncs = new Set<SyncConnection>();

    const request = async (method: string, path: string, body?: unknown) =>
        send(new URL(path, origin), method, {
            headers: sameOriginHeaders(origin, cookie),
            body: body === undefined ? undefined : JSON.stringify(body)
        });

    return {
        origin,
        clientId,
        cookie,
        request,
        async rpc(target, method, args = [], { dropReply = false } = {}) {
            const reply = await send(new URL('/api/rpc', origin), 'POST', {
                headers: { ...sameOriginHeaders(origin, cookie), 'X-Vrcx-Client': clientId },
                body: JSON.stringify({ target, method, args }, rpcReplacer),
                dropReply
            });
            if (reply === null) {
                return undefined;
            }
            const parsed = JSON.parse(reply.body || '{}');
            if (reply.status !== 200 || !parsed.ok) {
                throw new Error(`RPC ${target}.${method} failed: ${reply.status} ${parsed.error ?? reply.body}`);
            }
            return decodeRpcValue(parsed.result);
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
        async stream() {
            const url = new URL(`/api/stream?client=${encodeURIComponent(clientId)}`, origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            const socket = new WebSocket(url, { headers: sameOriginHeaders(origin, cookie) });
            const frames: unknown[] = [];
            socket.on('message', (data) => frames.push(parseFrame(data)));
            await new Promise<void>((resolve, reject) => {
                socket.once('open', () => resolve());
                socket.once('unexpected-response', (_req, res) =>
                    reject(new Error(`Stream upgrade refused: ${res.statusCode}`))
                );
                socket.once('error', reject);
            });
            const handle: ClientStream = {
                frames,
                socket,
                async waitForFrame(predicate, timeoutMs = 10_000) {
                    let found: unknown;
                    await waitFor(() => {
                        found = frames.find(predicate);
                        return found !== undefined;
                    }, timeoutMs);
                    return found;
                },
                close: () =>
                    new Promise<void>((resolve) => {
                        streams.delete(handle);
                        if (socket.readyState === WebSocket.CLOSED) {
                            resolve();
                            return;
                        }
                        socket.once('close', () => resolve());
                        socket.close();
                    })
            };
            streams.add(handle);
            return handle;
        },
        async connectSync({ protocol = 1, client = clientId, epoch, after } = {}) {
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
            await Promise.all([...streams, ...syncs].map((stream) => stream.close()));
        }
    };
}
