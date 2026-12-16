/**
 * The loopback bridge's routes and safety branches: host/cookie parsing,
 * health/HEAD/static fallbacks, launch/invoke validation and size limits,
 * WebSocket path rejection, broadcast and port-conflict errors.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsWebSocket } from 'ws';

import { startAgentBridge, type AgentBridge, type BridgeBackend } from '../../../client-desktop/agent/bridge.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

function tempSite() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-bridge-routes-'));
    const staticRoot = path.join(root, 'html');
    const setupRoot = path.join(root, 'client-desktop');
    const vrcxRoot = path.join(root, 'vrcx');
    fs.mkdirSync(path.join(staticRoot, 'assets', 'sub'), { recursive: true });
    fs.mkdirSync(setupRoot, { recursive: true });
    fs.mkdirSync(path.join(vrcxRoot, 'node_modules', 'qrcode-generator', 'dist'), { recursive: true });
    fs.writeFileSync(
        path.join(staticRoot, 'index.html'),
        '<!doctype html><html><head><title>VRCX</title></head><body><script src="/assets/app.js"></script></body></html>'
    );
    fs.writeFileSync(path.join(staticRoot, 'nohead.html'), '<body><script src="/assets/app.js"></script></body>');
    fs.writeFileSync(path.join(staticRoot, 'assets', 'app.js'), 'console.log("app");');
    fs.writeFileSync(
        path.join(staticRoot, 'assets', 'sub', 'index.html'),
        '<html><head></head><body>sub</body></html>'
    );
    fs.writeFileSync(path.join(staticRoot, 'data.bin'), 'binary-ish');
    fs.writeFileSync(path.join(setupRoot, 'setup.html'), '<html><head></head><body>setup</body></html>');
    fs.writeFileSync(path.join(setupRoot, 'setup.js'), 'console.log("setup");');
    fs.writeFileSync(path.join(vrcxRoot, 'node_modules', 'qrcode-generator', 'dist', 'qrcode.js'), 'var qrcode = {};');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, staticRoot, setupRoot, vrcxRoot };
}

function makeBackend(onInvoke?: (method: string, args: unknown[]) => unknown) {
    const listeners = new Set<(name: string, data: unknown) => void>();
    const invokes: { method: string; args: unknown[] }[] = [];
    const backend: BridgeBackend & { invokes: typeof invokes; emitEvent(name: string, data: unknown): void } = {
        invokes,
        emitEvent(name, data) {
            for (const listener of listeners) {
                listener(name, data);
            }
        },
        onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        async invoke(method, args) {
            invokes.push({ method, args });
            if (onInvoke) {
                return onInvoke(method, args);
            }
            return { method, args };
        }
    };
    return backend;
}

function rawRequest(
    base: string,
    requestPath: string,
    options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}
) {
    const url = new URL(base);
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request(
            {
                host: url.hostname,
                port: Number(url.port),
                path: requestPath,
                method: options.method ?? 'GET',
                headers: options.headers
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8')
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body !== undefined) {
            req.write(options.body);
        }
        req.end();
    });
}

async function loginCookie(bridge: AgentBridge): Promise<string> {
    const response = await fetch(bridge.appUrl, { redirect: 'manual' });
    const header = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? '';
    return header.split(';')[0];
}

function expectWsRejected(bridge: AgentBridge, urlPath: string, headers: Record<string, string>) {
    return new Promise<void>((resolve, reject) => {
        const socket = new WsWebSocket(`${bridge.origin.replace(/^http/, 'ws')}${urlPath}`, { headers });
        socket.on('open', () => {
            socket.close();
            reject(new Error('Socket unexpectedly opened'));
        });
        socket.on('error', () => resolve());
    });
}

describe('bridge routes, auth edges and static files', () => {
    it('serves health/HEAD/static fallbacks and refuses bad hosts, cookies and paths', async () => {
        const site = tempSite();
        const backend = makeBackend();
        const bridge = await startAgentBridge({
            backend,
            staticRoot: site.staticRoot,
            setupRoot: site.setupRoot,
            vrcxRoot: site.vrcxRoot,
            port: 0,
            token: 'tok'
        });
        cleanups.push(() => bridge.close());
        const cookie = await loginCookie(bridge);
        const headers = { Cookie: cookie };

        const health = await rawRequest(bridge.origin, '/__agent/health', { headers });
        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toEqual({ ok: true, pid: process.pid });

        // Malformed cookie entries are skipped or kept raw; the valid token still authorises.
        const mixed = await rawRequest(bridge.origin, '/', {
            headers: { Cookie: `${cookie}; bad=%E0%A4%A; novalue` }
        });
        expect(mixed.status).toBe(200);
        expect(mixed.body).toContain('/__agent/preload.js');
        const badCookie = await rawRequest(bridge.origin, '/__agent/health', {
            headers: { Cookie: 'vrcx_agent=wrong' }
        });
        expect(badCookie.status).toBe(401);
        const noCookie = await rawRequest(bridge.origin, '/__agent/health');
        expect(noCookie.status).toBe(401);

        const badHost = await rawRequest(bridge.origin, '/', {
            headers: { ...headers, Host: 'evil.example' }
        });
        expect(badHost.status).toBe(403);
        expect(badHost.body).toBe('Bad host');

        const head = await rawRequest(bridge.origin, '/assets/app.js', { method: 'HEAD', headers });
        expect(head.status).toBe(200);
        expect(head.body).toBe('');
        expect(head.headers['content-type']).toBe('text/javascript; charset=utf-8');

        // A directory's index.html is served; a directory without one is not.
        const subIndex = await rawRequest(bridge.origin, '/assets/sub/', { headers });
        expect(subIndex.status).toBe(200);
        expect(subIndex.body).toContain('sub');
        expect((await rawRequest(bridge.origin, '/assets', { headers })).status).toBe(404);
        const data = await rawRequest(bridge.origin, '/data.bin', { headers });
        expect(data.status).toBe(200);
        expect(data.headers['content-type']).toBe('application/octet-stream');

        expect((await rawRequest(bridge.origin, '/%E0%A4%A', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/%00', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/missing', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/setup.js', { headers })).status).toBe(200);
        expect((await rawRequest(bridge.origin, '/__agent/health', { method: 'GET', headers })).status).toBe(200);

        // POST to an unknown non-agent path is 405 after auth/origin checks.
        const post = await rawRequest(bridge.origin, '/somewhere', {
            method: 'POST',
            headers: { ...headers, Origin: bridge.origin, 'Content-Type': 'application/json' },
            body: '{}'
        });
        expect(post.status).toBe(405);
        // GET on the invoke endpoint is 405.
        const getInvoke = await rawRequest(bridge.origin, '/__agent/invoke', { headers });
        expect(getInvoke.status).toBe(405);

        // WebSocket upgrades require the right path, origin, cookie and host.
        await expectWsRejected(bridge, '/other', { Cookie: cookie, Origin: bridge.origin });
        await expectWsRejected(bridge, '/__agent/ws', { Cookie: cookie });
        await expectWsRejected(bridge, '/__agent/ws', { Origin: bridge.origin });
        await expectWsRejected(bridge, '/__agent/ws', { Cookie: 'vrcx_agent=wrong', Origin: bridge.origin });
        await expectWsRejected(bridge, '/__agent/ws', {
            Cookie: cookie,
            Origin: bridge.origin,
            Host: 'evil.example'
        });

        // A live socket receives broadcast/event frames; closing removes it.
        const socket = new WsWebSocket(`${bridge.origin.replace(/^http/, 'ws')}/__agent/ws`, {
            headers: { Cookie: cookie, Origin: bridge.origin }
        });
        cleanups.push(() => socket.close());
        const frames: any[] = [];
        socket.on('message', (payload) => frames.push(JSON.parse(String(payload))));
        await vi.waitFor(() => expect(frames.some((frame) => frame.type === 'ready')).toBe(true));
        bridge.broadcast('custom', { n: 1 });
        backend.emitEvent('sync', { type: 'message', data: 'x' });
        await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'event')).toHaveLength(2));
        socket.close();
        await vi.waitFor(() => expect(socket.readyState).toBe(socket.CLOSED));
    });

    it('handles launch and invoke validation, size limits and backend failures', async () => {
        const site = tempSite();
        const commands: unknown[] = [];
        const backend = makeBackend((method, args) => {
            if (method === 'agent.launchCommand') {
                commands.push(args[0]);
                if (args[0] === 'boom') {
                    throw new Error('launch failed');
                }
                if (args[0] === 'strboom') {
                    throw 'string launch failure';
                }
                return undefined;
            }
            if (method === 'fail-string') {
                throw 'raw failure';
            }
            if (method === 'nothing') {
                return undefined;
            }
            return { called: method, args };
        });
        const bridge = await startAgentBridge({
            backend,
            staticRoot: site.staticRoot,
            setupRoot: site.setupRoot,
            vrcxRoot: site.vrcxRoot,
            port: 0,
            token: 'tok'
        });
        cleanups.push(() => bridge.close());
        const cookie = await loginCookie(bridge);
        const baseHeaders = { Cookie: cookie, Origin: bridge.origin, 'Content-Type': 'application/json' };

        const launch = (body: string | Buffer) =>
            rawRequest(bridge.origin, '/__agent/launch', { method: 'POST', headers: baseHeaders, body });
        expect(await launch(JSON.stringify({ command: 'vrchat://launch' }))).toMatchObject({
            status: 200,
            body: JSON.stringify({ ok: true })
        });
        expect(commands).toEqual(['vrchat://launch']);
        // Empty body defaults to no command; still valid.
        expect(await launch('')).toMatchObject({ status: 200, body: JSON.stringify({ ok: true }) });
        expect(commands).toEqual(['vrchat://launch']);
        expect(await launch('{')).toMatchObject({ status: 400 });
        expect(JSON.parse((await launch(JSON.stringify({ command: 'boom' }))).body)).toEqual({
            ok: false,
            error: 'launch failed'
        });
        expect(JSON.parse((await launch(JSON.stringify({ command: 'strboom' }))).body)).toEqual({
            ok: false,
            error: 'string launch failure'
        });
        expect((await launch('x'.repeat(70 * 1024))).status).toBe(413);

        const invoke = (body: string | Buffer) =>
            rawRequest(bridge.origin, '/__agent/invoke', { method: 'POST', headers: baseHeaders, body });
        expect((await invoke('{')).status).toBe(400);
        expect(JSON.parse((await invoke('{')).body).error).toBe('Invalid JSON');
        expect(JSON.parse((await invoke('{"method":5}')).body).error).toBe('Invalid agent request');
        expect(JSON.parse((await invoke('{"method":"x","args":"no"}')).body).error).toBe('Invalid agent request');
        expect(JSON.parse((await invoke('{"method":"nothing"}')).body)).toEqual({ ok: true });
        expect(JSON.parse((await invoke('{"method":"echo","args":[1]}')).body)).toEqual({
            ok: true,
            result: { called: 'echo', args: [1] }
        });
        expect(JSON.parse((await invoke('{"method":"fail-string","args":[]}')).body)).toEqual({
            ok: false,
            error: 'raw failure'
        });

        // An oversized invoke body is refused without dispatching it.
        const tooLarge = await invoke('x'.repeat(8 * 1024 * 1024 + 10));
        expect(tooLarge.status).toBe(413);
        expect(JSON.parse(tooLarge.body)).toEqual({ ok: false, error: 'Request too large' });

        // A second bridge on the same port fails to listen.
        await expect(
            startAgentBridge({
                backend,
                staticRoot: site.staticRoot,
                setupRoot: site.setupRoot,
                vrcxRoot: site.vrcxRoot,
                port: bridge.port
            })
        ).rejects.toThrow(/EADDRINUSE|listen/i);
    });

    it('injects the preload into a page without a head and reports missing pages/files', async () => {
        const site = tempSite();
        fs.writeFileSync(
            path.join(site.staticRoot, 'index.html'),
            '<html><body><script type="module" src="/assets/app.js"></script></body></html>'
        );
        const backend = makeBackend();
        const bridge = await startAgentBridge({
            backend,
            staticRoot: site.staticRoot,
            setupRoot: site.setupRoot,
            vrcxRoot: site.vrcxRoot,
            port: 0,
            token: 'tok'
        });
        cleanups.push(() => bridge.close());
        const cookie = await loginCookie(bridge);
        const headers = { Cookie: cookie };

        const root = await rawRequest(bridge.origin, '/', { headers });
        expect(root.status).toBe(200);
        expect(root.body.indexOf('/__agent/preload.js')).toBeLessThan(root.body.indexOf('/assets/app.js'));

        // Missing setup and node_modules files return 404.
        fs.rmSync(path.join(site.setupRoot, 'setup.html'));
        fs.rmSync(path.join(site.setupRoot, 'setup.js'));
        expect((await rawRequest(bridge.origin, '/setup.js', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/setup/', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/setup/missing.js', { headers })).status).toBe(404);
        expect((await rawRequest(bridge.origin, '/node_modules/missing.js', { headers })).status).toBe(404);

        // A missing renderer bundle gets a specific 404 message.
        fs.rmSync(path.join(site.staticRoot, 'index.html'));
        const missing = await rawRequest(bridge.origin, '/', { headers });
        expect(missing.status).toBe(404);
        expect(missing.body).toContain('desktop renderer bundle is missing');
    });
});
