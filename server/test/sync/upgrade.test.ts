/**
 * `/api/sync`'s upgrade, through a real listening server: who is refused,
 * with what, and the close codes a connected client can see.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { openDatabase } from '../../src/db/database.ts';
import { setServerTotp } from '../../src/http-auth.ts';
import { createHttpServer } from '../../src/http-server.ts';
import { createSyncHub } from '../../src/sync/hub.ts';
import { generateTotpCode, generateTotpSecret } from '../../src/totp.ts';

// The server speaks protocol 2 here, so a client can be older as well as newer.
vi.mock('../../../shared/protocol/version.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../shared/protocol/version.ts')>()),
    PROTOCOL: 2
}));

const P = 2;
const SERVER_VERSION = '20261114.10';
const FOREIGN = 'https://evil.example';

type Outcome = {
    status: number;
    socket?: WebSocket;
    closed?: Promise<{ code: number; reason: string }>;
    first?: Promise<any>;
};

describe('/api/sync upgrade', () => {
    let dir: string;
    let handle: any;
    let server: import('node:http').Server;
    let closeSockets: (force?: boolean) => void;
    let origin: string;
    let secret: string;
    let ready = true;
    const hub = createSyncHub({ serverVersion: SERVER_VERSION, randomEpoch: () => 'epoch-1' });
    const open: WebSocket[] = [];

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-sync-upgrade-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        ({ server, closeSockets } = await createHttpServer(handle, {
            publicOrigin: null,
            syncHub: hub,
            accountReady: () => ready,
            serverVersion: SERVER_VERSION
        }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const socket of open) socket.terminate();
        closeSockets(true);
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    async function login(route = '/api/login'): Promise<{ token?: string; cookie?: string }> {
        const response = await fetch(`${origin}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(secret) })
        });
        const body = await response.json();
        return { token: body.token, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }

    function connect(query: string, headers: Record<string, string> = {}, wsOrigin?: string): Promise<Outcome> {
        return new Promise((resolve) => {
            const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/sync?${query}`, {
                headers,
                ...(wsOrigin ? { origin: wsOrigin } : {})
            });
            const closed = new Promise<{ code: number; reason: string }>((done) =>
                socket.once('close', (code, reason) => done({ code, reason: reason.toString() }))
            );
            const first = new Promise((done) => socket.once('message', (data) => done(JSON.parse(String(data)))));
            socket.once('open', () => {
                open.push(socket);
                resolve({ status: 101, socket, closed, first });
            });
            socket.once('unexpected-response', (_req, res) => {
                resolve({ status: res.statusCode ?? 0 });
                socket.terminate();
            });
            socket.on('error', () => resolve({ status: 0 }));
        });
    }

    const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

    it('refuses an upgrade without a session with 401', async () => {
        expect((await connect(`protocol=${P}&client=abcdefgh`)).status).toBe(401);
    });

    it('refuses a malformed query with 400', async () => {
        const { token } = await login();
        expect((await connect(`protocol=${P}&client=bad`, bearer(token))).status).toBe(400);
        expect((await connect('client=abcdefgh', bearer(token))).status).toBe(400);
    });

    it('refuses with 503 and Retry-After until the account is ready', async () => {
        const { token } = await login();
        ready = false;
        try {
            const reply = await new Promise<{ status: number; retryAfter: string }>((resolve) => {
                const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/sync?protocol=${P}&client=abcdefgh`, {
                    headers: bearer(token)
                });
                socket.on('error', () => {});
                socket.once('unexpected-response', (_req, res) => {
                    resolve({ status: res.statusCode, retryAfter: String(res.headers['retry-after']) });
                    socket.terminate();
                });
            });
            expect(reply).toEqual({ status: 503, retryAfter: '5' });
        } finally {
            ready = true;
        }
        const accepted = await connect(`protocol=${P}&client=abcdefgh`, bearer(token));
        expect(accepted.status).toBe(101);
        expect(await accepted.first).toMatchObject({ t: 'hello', protocol: P, serverVersion: SERVER_VERSION });
        accepted.socket.terminate();
    });

    it('closes a newer or an older client with 4002 and says which, with the server version', async () => {
        const { token } = await login();
        for (const [protocol, client] of [
            [P + 1, 'newer'],
            [P - 1, 'older']
        ] as const) {
            const outcome = await connect(`protocol=${protocol}&client=abcdefgh`, bearer(token));
            const closed = await outcome.closed;
            expect(closed.code).toBe(4002);
            expect(JSON.parse(closed.reason)).toEqual({ client, serverVersion: SERVER_VERSION });
        }
    });

    it('refuses a ninth connection for one session and a thirty-third in all with 503', async () => {
        const tokens = await Promise.all(Array.from({ length: 5 }, () => login().then((l) => l.token)));
        const sockets: WebSocket[] = [];
        for (let i = 0; i < 8; i++) {
            const outcome = await connect(`protocol=${P}&client=caps-a-${i}0000`, bearer(tokens[0]));
            expect(outcome.status).toBe(101);
            sockets.push(outcome.socket);
        }
        expect((await connect(`protocol=${P}&client=caps-a-90000`, bearer(tokens[0]))).status).toBe(503);
        // A client speaking another protocol counts against the caps too.
        expect((await connect(`protocol=${P + 1}&client=caps-a-90000`, bearer(tokens[0]))).status).toBe(503);
        // A reconnect of a client the hub holds replaces its connection, so it passes the cap.
        const again = await connect(`protocol=${P}&client=caps-a-00000`, bearer(tokens[0]));
        expect(again.status).toBe(101);
        sockets.push(again.socket);
        for (let t = 1; t < 4; t++) {
            for (let i = 0; i < 8; i++) {
                const outcome = await connect(`protocol=${P}&client=caps-${t}-${i}0000`, bearer(tokens[t]));
                expect(outcome.status).toBe(101);
                sockets.push(outcome.socket);
            }
        }
        expect(hub.stats().sessions).toBe(32);
        expect((await connect(`protocol=${P}&client=caps-last-0000`, bearer(tokens[4]))).status).toBe(503);
        const replacing = await connect(`protocol=${P}&client=caps-3-00000`, bearer(tokens[3]));
        expect(replacing.status).toBe(101);
        sockets.push(replacing.socket);
        await Promise.all(
            sockets
                .filter((socket) => socket.readyState !== WebSocket.CLOSED)
                .map(
                    (socket) =>
                        new Promise((resolve) => {
                            socket.once('close', resolve);
                            socket.terminate();
                        })
                )
        );
        await expect.poll(() => hub.stats().sessions).toBe(0);
    });

    it('closes the older of two connections with the same client id with 4004', async () => {
        const { token } = await login();
        const first = await connect(`protocol=${P}&client=same-client`, bearer(token));
        await first.first;
        const second = await connect(`protocol=${P}&client=same-client`, bearer(token));
        expect((await first.closed).code).toBe(4004);
        expect(second.socket.readyState).toBe(WebSocket.OPEN);
        second.socket.terminate();
    });

    it('closes with 4005 when the session is logged out, and the hub drops it at once', async () => {
        const { token } = await login();
        const outcome = await connect(`protocol=${P}&client=logout-client`, bearer(token));
        await outcome.first;
        const before = hub.stats().sessions;
        await fetch(`${origin}/api/logout`, { method: 'POST', headers: bearer(token) });
        expect(hub.stats().sessions).toBe(before - 1);
        expect((await outcome.closed).code).toBe(4005);
    });

    it('drops a client that sends an oversized frame, and keeps serving', async () => {
        const { token } = await login();
        const outcome = await connect(`protocol=${P}&client=oversize-client`, bearer(token));
        await outcome.first;
        outcome.socket.send('x'.repeat(64 * 1024));
        // Dropped at once: the client sees the connection end without a close frame.
        expect([1006, 1009]).toContain((await outcome.closed).code);
        await expect.poll(() => hub.stats().sessions).toBe(0);
        const again = await connect(`protocol=${P}&client=oversize-client`, bearer(token));
        expect(again.status).toBe(101);
        again.socket.terminate();
    });

    it('refuses a cookie upgrade from another origin with 403, and takes one from this origin', async () => {
        const { cookie } = await login('/api/web/login');
        expect((await connect(`protocol=${P}&client=cookie-client`, { Cookie: cookie }, FOREIGN)).status).toBe(403);
        const accepted = await connect(`protocol=${P}&client=cookie-client`, { Cookie: cookie }, origin);
        expect(accepted.status).toBe(101);
        accepted.socket.terminate();
    });

    it('closes sync clients with 4003 when the server shuts down', async () => {
        const { token } = await login();
        const outcome = await connect(`protocol=${P}&client=shutdown-client`, bearer(token));
        await outcome.first;
        closeSockets();
        expect((await outcome.closed).code).toBe(4003);
    });
});
