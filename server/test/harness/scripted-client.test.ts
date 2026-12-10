/**
 * The scripted client sends what a browser on a same-origin page sends,
 * because the server refuses a cookie request or socket upgrade without it.
 * Checked against a stub server, so no `serve` is needed.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { encodeRpcValue } from '../../../shared/protocol/codec.ts';
import { PROTOCOL } from '../../../shared/protocol/version.ts';
import { generateTotpSecret, verifyTotpCode } from '../../src/totp.ts';
import { connect } from './scripted-client.ts';

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

describe('scripted client', () => {
    let server: http.Server;
    let wss: WebSocketServer;
    let origin: string;
    let seen: Seen[];
    const totpSecret = generateTotpSecret();

    beforeEach(async () => {
        seen = [];
        const respond = async (req: http.IncomingMessage, res: http.ServerResponse) => {
            let body = '';
            for await (const chunk of req) {
                body += chunk;
            }
            seen.push({ method: req.method, path: req.url, headers: req.headers, body });
            if (req.url === '/api/web/login') {
                const ok = verifyTotpCode(totpSecret, JSON.parse(body).code);
                res.writeHead(ok ? 200 : 401, {
                    'Content-Type': 'application/json',
                    ...(ok ? { 'Set-Cookie': 'vrcx_session=token123; HttpOnly; SameSite=Strict; Path=/' } : {})
                });
                res.end(JSON.stringify({ ok }));
                return;
            }
            if (req.url === '/api/rpc') {
                const call = JSON.parse(body);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, result: encodeRpcValue(new Map([[call.method, call.args]])) }));
                return;
            }
            res.writeHead(404).end();
        };
        server = http.createServer((req, res) => {
            respond(req, res).catch((err) => res.writeHead(500).end(String(err)));
        });
        wss = new WebSocketServer({ server });
        wss.on('connection', (ws, req) => {
            seen.push({ method: 'UPGRADE', path: req.url, headers: req.headers, body: '' });
            if (req.url.startsWith('/api/sync')) {
                ws.send(
                    JSON.stringify(req.url.includes('protocol=0') ? { t: 'vrc' } : { t: 'hello', epoch: 'e1', seq: 3 })
                );
                ws.send(JSON.stringify({ t: 'row', seq: 4, rows: [1] }));
                return;
            }
            ws.send(JSON.stringify({ type: 'hello' }));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const client of wss.clients) {
            client.terminate();
        }
        await new Promise((resolve) => wss.close(resolve));
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    const expectBrowserHeaders = (headers: http.IncomingHttpHeaders) => {
        expect(headers.origin).toBe(origin);
        expect(headers['sec-fetch-site']).toBe('same-origin');
        expect(headers.cookie).toBe('vrcx_session=token123');
    };

    it('logs in with a current TOTP code and keeps the session cookie', async () => {
        const client = await connect({ origin, totpSecret });

        expect(client.cookie).toBe('vrcx_session=token123');
        expect(seen[0].method).toBe('POST');
        expect(seen[0].headers.origin).toBe(origin);
        expect(seen[0].headers['sec-fetch-site']).toBe('same-origin');
    });

    it('refuses to continue when the login is refused', async () => {
        await expect(connect({ origin, totpSecret: generateTotpSecret() })).rejects.toThrow(/Login refused: 401/);
    });

    it('rpc sends the cookie, the origin headers and the client id, and decodes the result', async () => {
        const client = await connect({ origin, totpSecret }, { clientId: 'client-a' });
        const result = await client.rpc('db', 'lookup', [new Set([1]), undefined, 'x']);

        const call = seen.find((s) => s.path === '/api/rpc');
        expectBrowserHeaders(call.headers);
        expect(call.headers['content-type']).toBe('application/json');
        expect(call.headers['x-vrcx-client']).toBe('client-a');
        expect(JSON.parse(call.body)).toEqual({
            target: 'db',
            method: 'lookup',
            args: [{ __rpcType: 'Set', values: [1] }, { __rpcType: 'undefined' }, 'x']
        });
        expect(result).toBeInstanceOf(Map);
        expect(result.get('lookup')).toEqual([new Set([1]), undefined, 'x']);
    });

    it('rpc with dropReply sends the call and returns without the reply', async () => {
        const client = await connect({ origin, totpSecret });

        expect(await client.rpc('config', 'setString', ['k', 'v'], { dropReply: true })).toBeUndefined();
        await expect.poll(() => seen.some((s) => s.path === '/api/rpc')).toBe(true);
    });

    it('connectSync sends the query and the browser headers, logs frames and sees heartbeats', async () => {
        const client = await connect({ origin, totpSecret }, { clientId: 'client-c1' });
        const sync = await client.connectSync({ epoch: 'e1', after: 4 });
        const upgrade = seen.find((s) => s.method === 'UPGRADE');
        expectBrowserHeaders(upgrade.headers);
        expect(upgrade.path).toBe(`/api/sync?protocol=${PROTOCOL}&client=client-c1&epoch=e1&after=4`);
        for (const ws of wss.clients) {
            ws.send(JSON.stringify({ t: 'vrc', seq: 5, raw: '{}' }));
            ws.send(JSON.stringify({ t: 'hb', seq: 5 }));
        }
        await sync.waitForFrame((frame) => frame.t === 'hb');
        expect(sync.hbSeen()).toBe(true);
        expect(sync.seqs()).toEqual([4, 5]);
        await client.close();
    });

    it('rpc sends a request id when given one, and requestStatus asks the request target', async () => {
        const client = await connect({ origin, totpSecret });
        await client.rpc('db', 'write', [], { requestId: 'req-1' });
        const status = await client.requestStatus('req-1', 500);

        const calls = seen.filter((s) => s.path === '/api/rpc');
        expect(calls[0].headers['x-vrcx-request']).toBe('req-1');
        expect(JSON.parse(calls[1].body)).toEqual({ target: 'request', method: 'status', args: ['req-1', 500] });
        expect(status.get('status')).toEqual(['req-1', 500]);
    });

    it('health throws while the server has no health route', async () => {
        const client = await connect({ origin, totpSecret });
        await expect(client.health()).rejects.toThrow(/GET \/api\/health answered 404/);
    });

    it('sync connects with the protocol, client, epoch and position, and resolves on hello', async () => {
        const client = await connect({ origin, totpSecret }, { clientId: 'client-c' });
        const sync = await client.sync({ epoch: 'e0', after: 7 });

        expect(sync.hello).toEqual({ t: 'hello', epoch: 'e1', seq: 3 });
        expect(await sync.waitForMessage('row', (m) => m.seq === 4, 5_000)).toEqual({ t: 'row', seq: 4, rows: [1] });
        const upgrade = seen.find((s) => s.method === 'UPGRADE');
        expectBrowserHeaders(upgrade.headers);
        expect(upgrade.path).toBe(`/api/sync?protocol=${PROTOCOL}&client=client-c&epoch=e0&after=7`);
        await client.close();
    });

    it('sync refuses a connection whose first message is not hello', async () => {
        const client = await connect({ origin, totpSecret });
        await expect(client.sync({ protocol: 0 })).rejects.toThrow(/first message is not hello/);
    });

    it('connectSync drops the connection after n frames', async () => {
        const client = await connect({ origin, totpSecret });
        const sync = await client.connectSync();
        sync.dropAfter(1);
        for (const ws of wss.clients) {
            ws.send(JSON.stringify({ t: 'vrc', seq: 1, raw: '{}' }));
        }
        expect((await sync.closed).code).toBe(1006);
    });
});
