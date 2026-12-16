/**
 * The loopback bridge: serves the built desktop renderer (and the setup page)
 * on 127.0.0.1, injects the preload-equivalent script and exposes the agent's
 * same-origin invoke endpoint and event WebSocket.
 *
 * Security: the listener binds loopback only; a per-run token from the URL is
 * exchanged for an HttpOnly SameSite=Strict cookie; every request needs that
 * cookie or the token, the Host must be loopback, and a present Origin (and
 * every WebSocket upgrade) must match the bridge's own origin. Server bearer
 * tokens never reach the browser.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { WebSocketServer } from 'ws';

import { BRIDGE_PRELOAD_SCRIPT } from './bridge-preload.ts';

const COOKIE_NAME = 'vrcx_agent';
const MAX_INVOKE_BYTES = 8 * 1024 * 1024;

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.webmanifest': 'application/manifest+json'
};

export type BridgeBackend = {
    invoke(method: string, args: unknown[]): unknown;
    onEvent(listener: (name: string, data: unknown) => void): () => void;
};

export type AgentBridgeOptions = {
    backend: BridgeBackend;
    /** The built desktop renderer directory (contains index.html and assets/). */
    staticRoot: string;
    /** The directory holding setup.html/setup.js (vrcx/client-desktop). */
    setupRoot?: string;
    /** The vrcx directory, for setup.html's node_modules/qrcode-generator. */
    vrcxRoot?: string;
    port?: number;
    host?: string;
    token?: string;
    log?: (message: string, detail?: unknown) => void;
};

export type AgentBridge = {
    origin: string;
    port: number;
    token: string;
    /** The tokenized URL that exchanges the token for the session cookie and opens the app. */
    appUrl: string;
    setupUrl: string;
    broadcast(name: string, data: unknown): void;
    close(): Promise<void>;
};

function injectPreload(html: string): string {
    const tag = '<script src="/__agent/preload.js"></script>';
    const head = /<head[^>]*>/i.exec(html);
    if (head) {
        return `${html.slice(0, head.index + head[0].length)}\n        ${tag}${html.slice(head.index + head[0].length)}`;
    }
    return `${tag}\n${html}`;
}

function parseCookies(header: string | undefined): Map<string, string> {
    const cookies = new Map<string, string>();
    if (!header) {
        return cookies;
    }
    for (const part of header.split(';')) {
        const cut = part.indexOf('=');
        if (cut < 0) {
            continue;
        }
        const name = part.slice(0, cut).trim();
        const value = part.slice(cut + 1).trim();
        try {
            cookies.set(name, decodeURIComponent(value));
        } catch {
            cookies.set(name, value);
        }
    }
    return cookies;
}

function sameToken(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}

function resolveWithin(root: string, relativePath: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(relativePath);
    } catch {
        return null;
    }
    if (decoded.includes('\0')) {
        return null;
    }
    const normalized = path.posix.normalize(decoded).replace(/^\/+/, '');
    if (normalized === '..' || normalized.startsWith('../')) {
        return null;
    }
    const full = path.resolve(root, normalized);
    const base = path.resolve(root);
    if (full !== base && !full.startsWith(base + path.sep)) {
        return null;
    }
    return full;
}

function findFile(root: string, relativePath: string): string | null {
    const candidate = resolveWithin(root, relativePath);
    if (!candidate) {
        return null;
    }
    try {
        const stat = statSync(candidate);
        if (stat.isFile()) {
            return candidate;
        }
        if (stat.isDirectory()) {
            const index = path.join(candidate, 'index.html');
            if (existsSync(index)) {
                return index;
            }
        }
    } catch {
        // Missing file: fall through.
    }
    return null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(text);
}

function sendText(res: http.ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string, inject = false) {
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    if (inject && (ext === '.html' || ext === '.htm')) {
        res.end(injectPreload(readFileSync(filePath, 'utf8')));
        return;
    }
    createReadStream(filePath).pipe(res);
}

export async function startAgentBridge(options: AgentBridgeOptions): Promise<AgentBridge> {
    const host = options.host ?? '127.0.0.1';
    const token = options.token ?? randomBytes(32).toString('hex');
    const log = options.log ?? (() => {});
    const setupRoot = options.setupRoot ?? options.staticRoot;
    const vrcxRoot = options.vrcxRoot ?? path.dirname(options.staticRoot);
    const clients = new Set<any>();
    let actualPort = options.port ?? 38450;
    let bridge: AgentBridge;

    const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
    const hostAllowed = (req: http.IncomingMessage) => {
        const hostHeader = String(req.headers.host ?? '').toLowerCase();
        const allowed = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
        return allowed.has(hostHeader);
    };
    const originAllowed = (req: http.IncomingMessage) => {
        const origin = req.headers.origin;
        if (!origin) {
            return true;
        }
        return allowedOrigins().has(String(origin));
    };
    const hasAuth = (req: http.IncomingMessage) => {
        const cookie = parseCookies(req.headers.cookie).get(COOKIE_NAME);
        return cookie !== undefined && sameToken(cookie, token);
    };
    async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
        try {
            if (!hostAllowed(req)) {
                sendText(res, 403, 'Bad host');
                return;
            }
            const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${actualPort}`}`);
            const pathname = url.pathname;

            if (req.method !== 'GET' && req.method !== 'HEAD') {
                if (!originAllowed(req)) {
                    sendText(res, 403, 'Foreign origin refused');
                    return;
                }
            }

            const queryToken = url.searchParams.get('token');
            if (queryToken !== null && (pathname === '/' || pathname === '/setup' || pathname === '/setup/')) {
                if (!sameToken(queryToken, token)) {
                    sendText(res, 401, 'Invalid token');
                    return;
                }
                const clean = new URL(url);
                clean.searchParams.delete('token');
                res.writeHead(302, {
                    Location: `${clean.pathname}${clean.search}`,
                    'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`
                });
                res.end();
                return;
            }

            if (!hasAuth(req)) {
                sendText(res, 401, 'Unauthorized');
                return;
            }

            if (pathname === '/__agent/health') {
                sendJson(res, 200, { ok: true, pid: process.pid });
                return;
            }

            if (pathname === '/__agent/preload.js') {
                sendText(res, 200, BRIDGE_PRELOAD_SCRIPT, 'text/javascript; charset=utf-8');
                return;
            }

            if (pathname === '/__agent/launch' && req.method === 'POST') {
                const chunks: Buffer[] = [];
                let size = 0;
                for await (const chunk of req) {
                    size += chunk.length;
                    if (size > 64 * 1024) {
                        sendJson(res, 413, { ok: false, error: 'Request too large' });
                        return;
                    }
                    chunks.push(chunk);
                }
                let command = '';
                try {
                    const request = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                    command = String(request.command ?? '');
                } catch {
                    sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
                    return;
                }
                try {
                    if (command) {
                        await options.backend.invoke('agent.launchCommand', [command]);
                    }
                    sendJson(res, 200, { ok: true });
                } catch (err) {
                    sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
                }
                return;
            }

            if (pathname === '/__agent/invoke') {
                if (req.method !== 'POST') {
                    sendText(res, 405, 'Method not allowed');
                    return;
                }
                const chunks: Buffer[] = [];
                let size = 0;
                for await (const chunk of req) {
                    size += chunk.length;
                    if (size > MAX_INVOKE_BYTES) {
                        sendJson(res, 413, { ok: false, error: 'Request too large' });
                        return;
                    }
                    chunks.push(chunk);
                }
                let request: any;
                try {
                    request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch {
                    sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
                    return;
                }
                if (typeof request?.method !== 'string' || !Array.isArray(request.args ?? [])) {
                    sendJson(res, 400, { ok: false, error: 'Invalid agent request' });
                    return;
                }
                try {
                    const result = await options.backend.invoke(request.method, request.args ?? []);
                    const reply: Record<string, unknown> = { ok: true };
                    if (result !== undefined) {
                        reply.result = result;
                    }
                    sendJson(res, 200, reply);
                } catch (err) {
                    sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
                }
                return;
            }

            if (req.method !== 'GET' && req.method !== 'HEAD') {
                sendText(res, 405, 'Method not allowed');
                return;
            }

            if (pathname === '/setup.js') {
                const file = findFile(setupRoot, 'setup.js');
                if (file) {
                    sendFile(req, res, file);
                } else {
                    sendText(res, 404, 'Not found');
                }
                return;
            }
            if (pathname === '/setup' || pathname === '/setup/') {
                const file = findFile(setupRoot, 'setup.html');
                if (file) {
                    sendFile(req, res, file, true);
                } else {
                    sendText(res, 404, 'Not found');
                }
                return;
            }
            if (pathname.startsWith('/setup/')) {
                const file = findFile(setupRoot, pathname.slice('/setup/'.length));
                if (file) {
                    sendFile(req, res, file, pathname.endsWith('.html'));
                } else {
                    sendText(res, 404, 'Not found');
                }
                return;
            }
            if (pathname.startsWith('/node_modules/')) {
                const file = findFile(vrcxRoot, pathname.slice(1));
                if (file) {
                    sendFile(req, res, file);
                } else {
                    sendText(res, 404, 'Not found');
                }
                return;
            }

            if (pathname === '/') {
                const file = findFile(options.staticRoot, 'index.html');
                if (!file) {
                    sendText(res, 404, 'The desktop renderer bundle is missing. Run pnpm run prod-linux.');
                    return;
                }
                sendFile(req, res, file, true);
                return;
            }
            const file = findFile(options.staticRoot, pathname.slice(1));
            if (file) {
                sendFile(req, res, file, false);
            } else {
                sendText(res, 404, 'Not found');
            }
        } catch (err) {
            log('Bridge request failed', err);
            if (!res.headersSent) {
                sendText(res, 500, 'Internal error');
            } else {
                res.end();
            }
        }
    }

    const server = http.createServer((req, res) => {
        void handleRequest(req, res);
    });

    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${actualPort}`}`);
        if (url.pathname !== '/__agent/ws') {
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
            socket.destroy();
            return;
        }
        const origin = req.headers.origin;
        if (!hostAllowed(req) || !hasAuth(req) || !origin || !allowedOrigins().has(String(origin))) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            clients.add(ws);
            ws.on('close', () => clients.delete(ws));
            ws.on('error', () => clients.delete(ws));
            ws.send(JSON.stringify({ type: 'ready' }));
        });
    });

    const unsubscribe = options.backend.onEvent((name, data) => {
        const text = JSON.stringify({ type: 'event', name, data });
        for (const client of clients) {
            if (client.readyState === 1) {
                client.send(text);
            }
        }
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 38450, host, () => {
            server.off('error', reject);
            const address = server.address();
            if (address && typeof address === 'object') {
                actualPort = address.port;
            }
            resolve();
        });
    });

    const origin = `http://${host}:${actualPort}`;
    bridge = {
        origin,
        port: actualPort,
        token,
        appUrl: `${origin}/?token=${encodeURIComponent(token)}`,
        setupUrl: `${origin}/setup/?token=${encodeURIComponent(token)}`,
        broadcast(name, data) {
            const text = JSON.stringify({ type: 'event', name, data });
            for (const client of clients) {
                if (client.readyState === 1) {
                    client.send(text);
                }
            }
        },
        async close() {
            unsubscribe();
            for (const client of clients) {
                try {
                    client.terminate();
                } catch {
                    // Already gone.
                }
            }
            clients.clear();
            await new Promise<void>((resolve) => wss.close(() => resolve()));
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections?.();
            });
        }
    };
    return bridge;
}
