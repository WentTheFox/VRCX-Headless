/**
 * Integration coverage for `server/src/http-server.ts`'s routes against a
 * real listening server — `rpc.test.ts`/`http-auth.test.ts` cover the
 * dispatch/auth logic in isolation, this is what actually wires them
 * together correctly over real HTTP.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Tests never reach the internet: `/api/update-info` asks GitHub for releases.
const { githubGet } = vi.hoisted(() => ({ githubGet: vi.fn(async () => []) }));
vi.mock('../src/github-api.ts', () => ({ githubGet }));

import { PROTOCOL } from '../../shared/protocol/version.ts';
import { openDatabase } from '../src/db/database.ts';
import { SESSION_TTL_MS, setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { createSyncHub } from '../src/sync/hub.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';
import { forgetCachedReleases } from '../src/update-release.ts';
import { LOGIN_MAX_FAILURES, LoginThrottle } from '../src/login-throttle.ts';

async function startServer(
    suffix: string,
    options: import('../src/http-server.ts').HttpServerOptions = {}
): Promise<{ dir: string; handle: any; server: import('node:http').Server; origin: string; secret: string }> {
    const dir = mkdtempSync(path.join(tmpdir(), `vrcx-headless-http-server-${suffix}-`));
    const syncHub = options.syncHub ?? createSyncHub();
    const handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        publish: syncHub.publish
    });
    await handle.configRepository.init();
    const secret = generateTotpSecret();
    await setServerTotp(handle, secret);

    const { server } = await createHttpServer(handle, { ...options, syncHub });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    return { dir, handle, server, origin, secret };
}

let syncClients = 0;
/** A `/api/sync` address, each with its own client id so no connection replaces another. */
function syncUrl(origin: string): string {
    syncClients += 1;
    return `${origin.replace('http', 'ws')}/api/sync?protocol=${PROTOCOL}&client=test-client-${String(syncClients).padStart(4, '0')}`;
}

async function post(origin: string, route: string, body: any, headers: Record<string, string> = {}) {
    const response = await fetch(`${origin}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
    });
    return {
        status: response.status,
        body: await response.json(),
        setCookie: response.headers.get('set-cookie')
    };
}

describe('/api/login', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('login');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('rejects a missing code', async () => {
        const { status, body } = await post(ctx.origin, '/api/login', {});
        expect(status).toBe(400);
        expect(body.ok).toBe(false);
    });

    it('rejects a wrong code', async () => {
        const { status, body } = await post(ctx.origin, '/api/login', {
            code: '000000'
        });
        expect(status).toBe(401);
        expect(body.ok).toBe(false);
    });

    it('accepts the current code and returns a session token', async () => {
        const { status, body } = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(typeof body.token).toBe('string');
    });

    it('refuses every sign-in, the right code too, once too many codes were wrong', async () => {
        for (let tried = 0; tried < LOGIN_MAX_FAILURES; tried += 1) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one wrong code after another
            expect((await post(ctx.origin, '/api/web/login', { code: '000000' })).status).toBe(401);
        }
        const response = await fetch(`${ctx.origin}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(ctx.secret) })
        });
        expect(response.status).toBe(429);
        expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    });
});

describe('LoginThrottle', () => {
    it('lets sign-ins through again once the oldest wrong code leaves the window', () => {
        let now = 0;
        const throttle = new LoginThrottle({ maxFailures: 2, windowMs: 1000, now: () => now });
        throttle.noteFailure();
        now = 400;
        throttle.noteFailure();
        expect(throttle.retryAfterMs()).toBe(600);
        now = 1000;
        expect(throttle.retryAfterMs()).toBe(0);
    });
});

describe('/api/totp/setup + /api/totp/confirm — already configured', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('configured');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    // Deliberately one-shot: once a secret exists, neither route works at
    // all, authenticated or not. Rotating is setup-totp-CLI-only, so the
    // browser never gets a second chance to see the secret/QR.
    it('setup is refused, even with a valid session', async () => {
        const login = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        const { status, body } = await post(
            ctx.origin,
            '/api/totp/setup',
            {},
            { Authorization: `Bearer ${login.body.token}` }
        );
        expect(status).toBe(403);
        expect(body.ok).toBe(false);
    });

    it('confirm is refused, even with a valid session and a correct code', async () => {
        const login = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        const otherSecret = generateTotpSecret();
        const { status, body } = await post(
            ctx.origin,
            '/api/totp/confirm',
            { secret: otherSecret, code: generateTotpCode(otherSecret) },
            { Authorization: `Bearer ${login.body.token}` }
        );
        expect(status).toBe(403);
        expect(body.ok).toBe(false);

        // The original secret must still be the only one that works.
        const stillWorks = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        expect(stillWorks.status).toBe(200);
    });
});

describe('/api/totp/setup + /api/totp/confirm — first-run enrollment', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;
    let server: import('node:http').Server;
    let origin: string;

    beforeEach(async () => {
        // No setServerTotp call here — this database genuinely has no
        // secret configured yet, the real state `serve` starts in before
        // anyone has ever run setup-totp or used the browser flow.
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-server-unconfigured-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
        ({ server } = await createHttpServer(handle));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('setup needs no auth and returns a fresh secret + provisioning URI', async () => {
        const { status, body } = await post(origin, '/api/totp/setup', {});
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(typeof body.secret).toBe('string');
        expect(body.uri.startsWith('otpauth://totp/')).toBe(true);
    });

    it('confirm rejects an invalid code without persisting anything', async () => {
        const setup = await post(origin, '/api/totp/setup', {});
        const { status, body } = await post(origin, '/api/totp/confirm', {
            secret: setup.body.secret,
            code: '000000'
        });
        expect(status).toBe(400);
        expect(body.ok).toBe(false);

        // Still unconfigured -- setup should still be reachable.
        const setupAgain = await post(origin, '/api/totp/setup', {});
        expect(setupAgain.status).toBe(200);
    });

    it('confirm with the correct code enrolls and returns a session, closing the door on any further setup', async () => {
        const setup = await post(origin, '/api/totp/setup', {});
        const confirm = await post(origin, '/api/totp/confirm', {
            secret: setup.body.secret,
            code: generateTotpCode(setup.body.secret)
        });
        expect(confirm.status).toBe(200);
        expect(confirm.body.ok).toBe(true);
        expect(typeof confirm.body.token).toBe('string');

        // Now configured: the new secret logs in for real...
        const login = await post(origin, '/api/login', {
            code: generateTotpCode(setup.body.secret)
        });
        expect(login.status).toBe(200);

        // ...and setup/confirm are both refused from here on, permanently
        // (this is the "one-shot" behaviour the previous describe block
        // exercises against a server that started already-configured).
        const setupAfter = await post(origin, '/api/totp/setup', {});
        expect(setupAfter.status).toBe(403);
    });
});

describe('/api/session/refresh', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('session-refresh');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('rejects without a valid session', async () => {
        const { status, body } = await post(ctx.origin, '/api/session/refresh', {});
        expect(status).toBe(401);
        expect(body.ok).toBe(false);
    });

    it('rotates a valid token into a new one, revoking the old one', async () => {
        const login = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        const oldToken = login.body.token;

        const refresh = await post(ctx.origin, '/api/session/refresh', {}, { Authorization: `Bearer ${oldToken}` });
        expect(refresh.status).toBe(200);
        expect(refresh.body.ok).toBe(true);
        expect(typeof refresh.body.token).toBe('string');
        expect(refresh.body.token).not.toBe(oldToken);

        const rpcArgs = {
            target: 'config',
            method: 'getString',
            args: ['lastUserLoggedIn', '']
        };
        const rpcWithOldToken = await post(ctx.origin, '/api/rpc', rpcArgs, {
            Authorization: `Bearer ${oldToken}`
        });
        expect(rpcWithOldToken.status).toBe(401);

        const rpcWithNewToken = await post(ctx.origin, '/api/rpc', rpcArgs, {
            Authorization: `Bearer ${refresh.body.token}`
        });
        expect(rpcWithNewToken.status).toBe(200);
    });
});

describe('/api/rpc — Map/Set return values survive the JSON round trip', () => {
    // Regression coverage for a real live bug (2026-08-23):
    // PreviousInstancesInfoDialog.vue's table view calls
    // database.getPlayersFromInstance() (a real Map) and does
    // Array.from(data.values()) expecting Map#values() — flattening the
    // Map to a bare [key, value][] array on the wire (the original fix for
    // "Map serializes to {}") made Array#values() yield the [key, value]
    // pairs themselves instead, so every row lost its own properties. This
    // asserts the wire shape client-side revival (rpc-client.js,
    // agent-rpc.js) depends on: a tagged {__rpcType, entries} object, not
    // a bare array.
    let ctx: Awaited<ReturnType<typeof startServer>>;
    let token: string;

    beforeEach(async () => {
        ctx = await startServer('rpc-map-set');
        const login = await post(ctx.origin, '/api/login', {
            code: generateTotpCode(ctx.secret)
        });
        token = login.body.token;
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('tags a Map result with its entries, not a bare array', async () => {
        // Real method names, standing in: the db target runs only what the database manifest lists.
        const original = ctx.handle.database.getMutualGraphSnapshot;
        ctx.handle.database.getMutualGraphSnapshot = async () =>
            new Map([
                ['alice', { displayName: 'alice', time: 42 }],
                ['bob', { displayName: 'bob', time: 7 }]
            ]);

        const { status, body } = await post(
            ctx.origin,
            '/api/rpc',
            { target: 'db', method: 'getMutualGraphSnapshot', args: [] },
            { Authorization: `Bearer ${token}` }
        );

        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.result.__rpcType).toBe('Map');
        expect(body.result.entries).toEqual([
            ['alice', { displayName: 'alice', time: 42 }],
            ['bob', { displayName: 'bob', time: 7 }]
        ]);

        ctx.handle.database.getMutualGraphSnapshot = original;
    });

    it('tags a Set result with its values, not a bare array', async () => {
        const original = ctx.handle.database.getAllDistinctTags;
        ctx.handle.database.getAllDistinctTags = async () => new Set(['alice', 'bob']);

        const { status, body } = await post(
            ctx.origin,
            '/api/rpc',
            { target: 'db', method: 'getAllDistinctTags', args: [] },
            { Authorization: `Bearer ${token}` }
        );

        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.result.__rpcType).toBe('Set');
        expect(body.result.values).toEqual(['alice', 'bob']);

        ctx.handle.database.getAllDistinctTags = original;
    });
});

describe('/api/web/* — cookie-only mirrors never expose the raw token', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('web-cookie-only');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('/api/web/login sets a session cookie but never returns the token', async () => {
        const { status, body, setCookie } = await post(ctx.origin, '/api/web/login', {
            code: generateTotpCode(ctx.secret)
        });
        expect(status).toBe(200);
        expect(body).toEqual({ ok: true });
        expect(body.token).toBeUndefined();
        expect(setCookie).toMatch(/^vrcx_session=.+; HttpOnly; SameSite=Strict; Path=\//);
        // Without Max-Age this becomes a browser *session* cookie, deleted
        // on browser close well before SESSION_TTL_MS's 180-day server-side
        // expiry — found live, this silently forced re-auth far sooner than
        // intended.
        expect(setCookie).toMatch(/; Max-Age=15552000(;|$)/);
    });

    it('the cookie from /api/web/login actually authenticates /api/rpc', async () => {
        const login = await post(ctx.origin, '/api/web/login', {
            code: generateTotpCode(ctx.secret)
        });
        const cookie = login.setCookie.split(';')[0];
        const rpc = await post(
            ctx.origin,
            '/api/rpc',
            {
                target: 'config',
                method: 'getString',
                args: ['lastUserLoggedIn', '']
            },
            { Cookie: cookie, Origin: ctx.origin }
        );
        expect(rpc.status).toBe(200);
    });

    it('/api/web/session/refresh rotates the cookie without ever returning a token', async () => {
        const login = await post(ctx.origin, '/api/web/login', {
            code: generateTotpCode(ctx.secret)
        });
        const oldCookie = login.setCookie.split(';')[0];

        const refresh = await post(
            ctx.origin,
            '/api/web/session/refresh',
            {},
            { Cookie: oldCookie, Origin: ctx.origin }
        );
        expect(refresh.status).toBe(200);
        expect(refresh.body).toEqual({ ok: true });
        expect(refresh.body.token).toBeUndefined();
        const newCookie = refresh.setCookie.split(';')[0];
        expect(newCookie).not.toBe(oldCookie);

        // the old cookie is revoked, matching the bearer route's own behaviour
        const rpcWithOldCookie = await post(
            ctx.origin,
            '/api/rpc',
            {
                target: 'config',
                method: 'getString',
                args: ['lastUserLoggedIn', '']
            },
            { Cookie: oldCookie, Origin: ctx.origin }
        );
        expect(rpcWithOldCookie.status).toBe(401);

        const rpcWithNewCookie = await post(
            ctx.origin,
            '/api/rpc',
            {
                target: 'config',
                method: 'getString',
                args: ['lastUserLoggedIn', '']
            },
            { Cookie: newCookie, Origin: ctx.origin }
        );
        expect(rpcWithNewCookie.status).toBe(200);
    });

    it('/api/web/session/refresh rejects without a valid cookie', async () => {
        const { status, body } = await post(ctx.origin, '/api/web/session/refresh', {});
        expect(status).toBe(401);
        expect(body.ok).toBe(false);
    });
});

describe('Secure cookie flag', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('secure-cookie-plain');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('omits ; Secure on a plain-HTTP listener with no trust-proxy option', async () => {
        const { setCookie } = await post(ctx.origin, '/api/web/login', {
            code: generateTotpCode(ctx.secret)
        });
        expect(setCookie).not.toMatch(/; Secure/);
    });
});

describe('Secure cookie flag — trustProxy', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;
    let server: import('node:http').Server;
    let origin: string;
    let secret: string;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-server-trust-proxy-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
        secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        ({ server } = await createHttpServer(handle, { trustProxy: true }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('still omits ; Secure when the forwarded-proto header is absent', async () => {
        const { setCookie } = await post(origin, '/api/web/login', {
            code: generateTotpCode(secret)
        });
        expect(setCookie).not.toMatch(/; Secure/);
    });

    it('adds ; Secure when X-Forwarded-Proto: https is present, even though the listener itself is plain HTTP', async () => {
        const { setCookie } = await post(
            origin,
            '/api/web/login',
            { code: generateTotpCode(secret) },
            { 'X-Forwarded-Proto': 'https' }
        );
        expect(setCookie).toMatch(/; Secure/);
    });

    it('ignores a spoofed X-Forwarded-Proto for any value other than https', async () => {
        const { setCookie } = await post(
            origin,
            '/api/web/login',
            { code: generateTotpCode(secret) },
            { 'X-Forwarded-Proto': 'http' }
        );
        expect(setCookie).not.toMatch(/; Secure/);
    });
});

describe('/api/update-info', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('update-info');
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('answers with no auth required at all — the desktop client needs this before it has (or attempts) a session', async () => {
        // An answer another test left cached would never reach GitHub.
        forgetCachedReleases();
        const response = await fetch(`${ctx.origin}/api/update-info`);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(typeof body.serverVersion).toBe('string');
        expect(body.release).toBeNull();
        expect(githubGet).toHaveBeenCalled();
    });
});

describe("/api/rpc — the update repository is the operator's", () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;
    let token: string;

    beforeEach(async () => {
        delete process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO;
        ctx = await startServer('update-repo');
        const login = await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) });
        token = login.body.token;
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('refuses a client write and tells no other client about it', async () => {
        const { WebSocket } = await import('ws');
        const messages: any[] = [];
        const socket = new WebSocket(syncUrl(ctx.origin), {
            headers: { Authorization: `Bearer ${token}` }
        });
        socket.on('message', (data) => {
            const message = JSON.parse(data.toString());
            if (message.t === 'config') messages.push(message);
        });
        await new Promise((resolve, reject) => {
            socket.once('open', resolve);
            socket.once('error', reject);
        });
        try {
            const { status, body } = await post(
                ctx.origin,
                '/api/rpc',
                { target: 'config', method: 'setString', args: ['VRCX_forkUpdateRepo', 'attacker/repo'] },
                { Authorization: `Bearer ${token}`, 'X-Vrcx-Client': 'write-bbbb-0002' }
            );
            expect(status).toBe(200);
            expect(body.ok).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 150));
            expect(messages).toEqual([]);
            expect(await ctx.handle.configRepository.getString('VRCX_forkUpdateRepo', '')).toBe('');
        } finally {
            socket.terminate();
        }
    });
});

describe('/api/rpc — saved logins stay on the server', () => {
    // A fixture value, searched for in everything a client receives.
    const STORED_PASSWORD = 'fixture-stored-pw-7c1e';
    const storedValue = JSON.stringify({
        usr_a: {
            user: { id: 'usr_a' },
            loginParams: { username: 'alpha', password: STORED_PASSWORD, endpoint: '', websocket: '' },
            cookies: 'fixture-cookie-blob'
        }
    });

    let ctx: Awaited<ReturnType<typeof startServer>>;
    let token: string;
    const captured: string[] = [];

    async function rpc(method: string, args: any[], clientId: string) {
        const response = await fetch(`${ctx.origin}/api/rpc`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                'X-Vrcx-Client': clientId,
                'X-Vrcx-Request': randomUUID()
            },
            body: JSON.stringify({ target: 'config', method, args })
        });
        const text = await response.text();
        captured.push(text);
        return JSON.parse(text);
    }

    beforeEach(async () => {
        ctx = await startServer('saved-credentials');
        await ctx.handle.configRepository.setString('savedCredentials', storedValue);
        const login = await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) });
        token = login.body.token;
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    it('reads with the placeholder, relays a write without its value and keeps the stored password', async () => {
        const { WebSocket } = await import('ws');
        const frames: any[] = [];
        const socket = new WebSocket(syncUrl(ctx.origin), {
            headers: { Authorization: `Bearer ${token}` }
        });
        socket.on('message', (data) => {
            captured.push(data.toString());
            frames.push(JSON.parse(data.toString()));
        });
        await new Promise((resolve, reject) => {
            socket.once('open', resolve);
            socket.once('error', reject);
        });
        try {
            const read = await rpc('getString', ['savedCredentials', '{}'], 'write-cred-0002');
            expect(read.ok).toBe(true);
            const clientCopy = JSON.parse(read.result.value);
            expect(clientCopy.usr_a.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
            expect(clientCopy.usr_a).not.toHaveProperty('cookies');

            const asObject = await rpc('getObject', ['savedCredentials', {}], 'write-cred-0002');
            expect(asObject.result.value.usr_a.loginParams.password).toBe(PASSWORD_PLACEHOLDER);

            // What upstream writes back after a login: the copy it read, with what the login changed.
            clientCopy.usr_a.user.displayName = 'Alpha';
            const write = await rpc('setString', ['savedCredentials', JSON.stringify(clientCopy)], 'write-cred-0002');
            expect(write.ok).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 150));
            const frame = frames.find((f) => f.key === 'savedCredentials');
            expect(frame).toBeDefined();
            expect(frame).not.toHaveProperty('value');

            const kept = JSON.parse(await ctx.handle.configRepository.getString('savedCredentials', '{}'));
            expect(kept.usr_a.loginParams.password).toBe(STORED_PASSWORD);
            expect(kept.usr_a.cookies).toBe('fixture-cookie-blob');

            const refused = await rpc('setObject', ['savedCredentials', {}], 'write-cred-0002');
            expect(refused.ok).toBe(false);
        } finally {
            socket.terminate();
        }
        expect(captured.length).toBeGreaterThan(0);
        for (const text of captured) {
            expect(text).not.toContain(STORED_PASSWORD);
        }
    });
});

describe('the old socket paths', () => {
    it('destroys an upgrade to /api/stream or /api/agent like any unknown path', async () => {
        const ctx = await startServer('old-stream');
        try {
            const { WebSocket } = await import('ws');
            const token = (await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) })).body.token;
            for (const route of ['/api/stream', '/api/stream/', '/api/agent']) {
                const socket = new WebSocket(`${ctx.origin.replace('http', 'ws')}${route}`, {
                    headers: { Authorization: `Bearer ${token}` }
                });
                const outcome = await new Promise<string>((resolve) => {
                    socket.once('open', () => resolve('open'));
                    socket.once('unexpected-response', (_req, res) => resolve(`status ${res.statusCode}`));
                    socket.once('error', (err) => resolve(`error ${err.message}`));
                });
                socket.terminate();
                expect(outcome).toMatch(/^error /);
            }
        } finally {
            await new Promise((resolve) => ctx.server.close(resolve));
            ctx.handle.close();
            rmSync(ctx.dir, { recursive: true, force: true });
        }
    });
});

describe('socket shutdown', () => {
    it('closes sync clients with 4003, so they reconnect with back-off', async () => {
        const { WebSocket } = await import('ws');
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-server-shutdown-'));
        const handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        const secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        const { server, closeSockets } = await createHttpServer(handle, { syncHub: createSyncHub() });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        try {
            const login = await post(origin, '/api/login', { code: generateTotpCode(secret) });
            const socket = new WebSocket(syncUrl(origin), {
                headers: { Authorization: `Bearer ${login.body.token}` }
            });
            await new Promise((resolve, reject) => {
                socket.once('open', resolve);
                socket.once('error', reject);
            });
            const closed = new Promise((resolve) => socket.once('close', (code) => resolve(code)));
            closeSockets();
            expect(await closed).toBe(4003);
        } finally {
            await new Promise((resolve) => server.close(resolve));
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('cookie requests must be same-origin JSON', () => {
    const FOREIGN = 'https://evil.example';
    const rpcBody = { target: 'config', method: 'getString', args: ['lastUserLoggedIn', ''] };
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('origin', { apiEnabled: true, publicOrigin: null });
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    /** Signs in as the browser does and returns its cookie. */
    async function browserCookie(): Promise<string> {
        const login = await post(ctx.origin, '/api/web/login', { code: generateTotpCode(ctx.secret) });
        return login.setCookie.split(';')[0];
    }

    async function bearerToken(): Promise<string> {
        const login = await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) });
        return login.body.token;
    }

    async function send(method: string, route: string, headers: Record<string, string>, body?: string) {
        const response = await fetch(`${ctx.origin}${route}`, { method, headers, body });
        return { status: response.status, body: await response.json().catch(() => null) };
    }

    it('refuses a cookie RPC from another origin and accepts the same call with a bearer token', async () => {
        const cookie = await browserCookie();
        const refused = await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, Origin: FOREIGN });
        expect(refused.status).toBe(403);
        expect(refused.body).toEqual({ ok: false, error: 'Cross-origin request refused' });

        const token = await bearerToken();
        const accepted = await post(ctx.origin, '/api/rpc', rpcBody, {
            Authorization: `Bearer ${token}`,
            Origin: FOREIGN
        });
        expect(accepted.status).toBe(200);
    });

    it('accepts a cookie RPC from this origin, or with Sec-Fetch-Site: same-origin and no Origin', async () => {
        const cookie = await browserCookie();
        expect((await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, Origin: ctx.origin })).status).toBe(200);
        expect(
            (await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' })).status
        ).toBe(200);
        expect((await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie })).status).toBe(403);
    });

    it('refuses a same-origin cookie RPC whose body is not JSON', async () => {
        const cookie = await browserCookie();
        const { status } = await send(
            'POST',
            '/api/rpc',
            { Cookie: cookie, Origin: ctx.origin, 'Content-Type': 'text/plain' },
            JSON.stringify(rpcBody)
        );
        expect(status).toBe(403);
    });

    it('applies the same rule to the API key routes', async () => {
        const cookie = await browserCookie();
        const json = { 'Content-Type': 'application/json' };
        const createBody = JSON.stringify({ name: 'origin test', scopes: ['profile:read'] });

        expect((await send('POST', '/api/keys', { ...json, Cookie: cookie, Origin: FOREIGN }, createBody)).status).toBe(
            403
        );
        const created = await send('POST', '/api/keys', { ...json, Cookie: cookie, Origin: ctx.origin }, createBody);
        expect(created.status).toBe(201);
        const id = encodeURIComponent(created.body.record.id);

        expect((await send('DELETE', `/api/keys/${id}`, { Cookie: cookie, Origin: FOREIGN })).status).toBe(403);
        expect((await send('DELETE', `/api/keys/${id}`, { Cookie: cookie, Origin: ctx.origin })).status).toBe(200);
        // A read is not state-changing, so it needs no Origin.
        expect((await send('GET', '/api/keys', { Cookie: cookie, Origin: FOREIGN })).status).toBe(200);
    });

    it('applies the same rule to the browser session refresh and to logout', async () => {
        const cookie = await browserCookie();
        expect(
            (await post(ctx.origin, '/api/web/session/refresh', {}, { Cookie: cookie, Origin: FOREIGN })).status
        ).toBe(403);
        expect((await send('POST', '/api/logout', { Cookie: cookie, Origin: FOREIGN })).status).toBe(403);
        // The cookie still works: neither refused request ended the session.
        expect((await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, Origin: ctx.origin })).status).toBe(200);

        const refreshed = await post(
            ctx.origin,
            '/api/web/session/refresh',
            {},
            { Cookie: cookie, Origin: ctx.origin }
        );
        expect(refreshed.status).toBe(200);
        const newCookie = refreshed.setCookie.split(';')[0];
        // As HeadlessServerStatus.vue sends it: a POST with no body.
        expect((await send('POST', '/api/logout', { Cookie: newCookie, Origin: ctx.origin })).status).toBe(200);
        expect((await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: newCookie, Origin: ctx.origin })).status).toBe(
            401
        );
    });

    it('refuses a cookie sync socket from another origin and accepts one from this origin', async () => {
        const { WebSocket } = await import('ws');
        const cookie = await browserCookie();
        const open = (origin: string) =>
            new Promise<number>((resolve) => {
                const socket = new WebSocket(syncUrl(ctx.origin), {
                    headers: { Cookie: cookie },
                    origin
                });
                socket.once('open', () => {
                    socket.terminate();
                    resolve(101);
                });
                socket.once('unexpected-response', (_req, res) => {
                    socket.terminate();
                    resolve(res.statusCode ?? 0);
                });
                socket.once('error', () => resolve(0));
            });
        expect(await open(FOREIGN)).toBe(403);
        expect(await open(ctx.origin)).toBe(101);
    });

    it('takes only a bearer token at /api/session/refresh', async () => {
        const cookie = await browserCookie();
        const cookieOnly = await post(ctx.origin, '/api/session/refresh', {}, { Cookie: cookie, Origin: ctx.origin });
        expect(cookieOnly.status).toBe(401);
        expect(cookieOnly.body.token).toBeUndefined();

        const token = await bearerToken();
        const refreshed = await post(ctx.origin, '/api/session/refresh', {}, { Authorization: `Bearer ${token}` });
        expect(refreshed.status).toBe(200);
        expect(typeof refreshed.body.token).toBe('string');
    });
});

describe('cookie requests behind a proxy', () => {
    const rpcBody = { target: 'config', method: 'getString', args: ['lastUserLoggedIn', ''] };

    async function cookieFor(ctx: Awaited<ReturnType<typeof startServer>>) {
        const login = await post(ctx.origin, '/api/web/login', { code: generateTotpCode(ctx.secret) });
        return login.setCookie.split(';')[0];
    }

    it('compares with VRCX_PUBLIC_ORIGIN, not Host, when it is set', async () => {
        const ctx = await startServer('public-origin', { publicOrigin: 'https://vrcx.example.org' });
        try {
            const cookie = await cookieFor(ctx);
            const viaProxy = await post(ctx.origin, '/api/rpc', rpcBody, {
                Cookie: cookie,
                Origin: 'https://vrcx.example.org'
            });
            expect(viaProxy.status).toBe(200);
            const viaHost = await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, Origin: ctx.origin });
            expect(viaHost.status).toBe(403);
        } finally {
            await new Promise((resolve) => ctx.server.close(resolve));
            ctx.handle.close();
            rmSync(ctx.dir, { recursive: true, force: true });
        }
    });

    it('uses X-Forwarded-Host under trustProxy', async () => {
        const ctx = await startServer('forwarded-host', { trustProxy: true, publicOrigin: null });
        try {
            const cookie = await cookieFor(ctx);
            const forwarded = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'vrcx.example.org' };
            const accepted = await post(ctx.origin, '/api/rpc', rpcBody, {
                ...forwarded,
                Cookie: cookie,
                Origin: 'https://vrcx.example.org'
            });
            expect(accepted.status).toBe(200);
            const refused = await post(ctx.origin, '/api/rpc', rpcBody, {
                ...forwarded,
                Cookie: cookie,
                Origin: ctx.origin
            });
            expect(refused.status).toBe(403);
        } finally {
            await new Promise((resolve) => ctx.server.close(resolve));
            ctx.handle.close();
            rmSync(ctx.dir, { recursive: true, force: true });
        }
    });

    it('trusts Sec-Fetch-Site over Origin, so proxies that change the scheme or Host need no setting', async () => {
        const ctx = await startServer('fetch-site', { publicOrigin: null });
        try {
            const cookie = await cookieFor(ctx);
            const https = ctx.origin.replace('http:', 'https:');
            // A TLS-terminating proxy that keeps Host, without --trust-proxy (Caddy's default).
            const tlsProxy = await post(ctx.origin, '/api/rpc', rpcBody, {
                Cookie: cookie,
                Origin: https,
                'Sec-Fetch-Site': 'same-origin'
            });
            expect(tlsProxy.status).toBe(200);
            // Vite's dev proxy, which rewrites Host to the server's.
            const devProxy = await post(ctx.origin, '/api/rpc', rpcBody, {
                Cookie: cookie,
                Origin: 'http://localhost:5173',
                'Sec-Fetch-Site': 'same-origin'
            });
            expect(devProxy.status).toBe(200);
            // A browser that sends no Sec-Fetch-Site still gets the Origin comparison.
            const noFetchSite = await post(ctx.origin, '/api/rpc', rpcBody, { Cookie: cookie, Origin: https });
            expect(noFetchSite.status).toBe(403);
            // Another site whose Origin happens to look like this server's.
            const crossSite = await post(ctx.origin, '/api/rpc', rpcBody, {
                Cookie: cookie,
                Origin: ctx.origin,
                'Sec-Fetch-Site': 'cross-site'
            });
            expect(crossSite.status).toBe(403);
        } finally {
            await new Promise((resolve) => ctx.server.close(resolve));
            ctx.handle.close();
            rmSync(ctx.dir, { recursive: true, force: true });
        }
    });
});

describe('sockets follow their session', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;

    beforeEach(async () => {
        ctx = await startServer('socket-session', { publicOrigin: null });
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    async function openSync(origin: string, headers: Record<string, string>) {
        const { WebSocket } = await import('ws');
        const socket = new WebSocket(syncUrl(origin), { headers, origin });
        await new Promise((resolve, reject) => {
            socket.once('open', resolve);
            socket.once('error', reject);
        });
        const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
        return { socket, closed };
    }

    /** Whether the socket is still open a moment later, by when a close frame would have arrived. */
    async function stillOpen(socket: import('ws').WebSocket): Promise<boolean> {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return socket.readyState === socket.OPEN;
    }

    async function bearerLogin(): Promise<string> {
        return (await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) })).body.token;
    }

    it("closes a logged-out session's sockets with 4005 and leaves other sessions' open", async () => {
        const tokenA = await bearerLogin();
        const tokenB = await bearerLogin();
        const a = await openSync(ctx.origin, { Authorization: `Bearer ${tokenA}` });
        const b = await openSync(ctx.origin, { Authorization: `Bearer ${tokenB}` });

        expect((await post(ctx.origin, '/api/logout', {}, { Authorization: `Bearer ${tokenA}` })).status).toBe(200);

        expect(await a.closed).toBe(4005);
        expect(await stillOpen(b.socket)).toBe(true);
        b.socket.terminate();
    });

    it('moves a bearer socket to the refreshed session, and closes it when that one ends', async () => {
        const token = await bearerLogin();
        const sync = await openSync(ctx.origin, { Authorization: `Bearer ${token}` });

        const refreshed = await post(ctx.origin, '/api/session/refresh', {}, { Authorization: `Bearer ${token}` });
        expect(refreshed.status).toBe(200);
        expect(await stillOpen(sync.socket)).toBe(true);

        await post(ctx.origin, '/api/logout', {}, { Authorization: `Bearer ${refreshed.body.token}` });
        expect(await sync.closed).toBe(4005);
    });

    it("keeps every tab's sync socket open through a browser launch's cookie refresh", async () => {
        const login = await post(ctx.origin, '/api/web/login', { code: generateTotpCode(ctx.secret) });
        const cookieA = login.setCookie.split(';')[0];
        const tab = await openSync(ctx.origin, { Cookie: cookieA });

        const refreshed = await post(
            ctx.origin,
            '/api/web/session/refresh',
            {},
            { Cookie: cookieA, Origin: ctx.origin }
        );
        expect(refreshed.status).toBe(200);
        const cookieB = refreshed.setCookie.split(';')[0];
        expect(await stillOpen(tab.socket)).toBe(true);

        await post(ctx.origin, '/api/logout', {}, { Cookie: cookieB, Origin: ctx.origin });
        expect(await tab.closed).toBe(4005);
    });

    it('gives two tabs refreshing the same cookie at once the same new cookie', async () => {
        const login = await post(ctx.origin, '/api/web/login', { code: generateTotpCode(ctx.secret) });
        const cookieA = login.setCookie.split(';')[0];
        const refresh = () => post(ctx.origin, '/api/web/session/refresh', {}, { Cookie: cookieA, Origin: ctx.origin });

        const [first, second] = await Promise.all([refresh(), refresh()]);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(second.setCookie.split(';')[0]).toBe(first.setCookie.split(';')[0]);
    });

    it('closes the moved sockets when the pre-refresh token logs out', async () => {
        const token = await bearerLogin();
        const sync = await openSync(ctx.origin, { Authorization: `Bearer ${token}` });
        const refreshed = await post(ctx.origin, '/api/session/refresh', {}, { Authorization: `Bearer ${token}` });
        expect(refreshed.status).toBe(200);

        await post(ctx.origin, '/api/logout', {}, { Authorization: `Bearer ${token}` });
        expect(await sync.closed).toBe(4005);
        const again = await post(ctx.origin, '/api/session/refresh', {}, { Authorization: `Bearer ${token}` });
        expect(again.status).toBe(401);
    });

    it('closes a socket once its session expires', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        const expiring = await startServer('socket-expiry', { publicOrigin: null });
        try {
            const token = (await post(expiring.origin, '/api/login', { code: generateTotpCode(expiring.secret) })).body
                .token;
            const sync = await openSync(expiring.origin, { Authorization: `Bearer ${token}` });

            vi.setSystemTime(Date.now() + SESSION_TTL_MS + 1000);
            vi.advanceTimersByTime(60 * 1000);

            expect(await sync.closed).toBe(4005);
        } finally {
            vi.useRealTimers();
            await new Promise((resolve) => expiring.server.close(resolve));
            expiring.handle.close();
            rmSync(expiring.dir, { recursive: true, force: true });
        }
    });
});

// An installed client older than the server must be able to reach a newer one: these are what it relies on.
describe('clients older than the server', () => {
    let ctx: Awaited<ReturnType<typeof startServer>>;
    let token: string;

    beforeEach(async () => {
        ctx = await startServer('old-client');
        token = (await post(ctx.origin, '/api/login', { code: generateTotpCode(ctx.secret) })).body.token;
        await ctx.handle.configRepository.setBool('VRCX_old_client', true);
    });

    afterEach(async () => {
        await new Promise((resolve) => ctx.server.close(resolve));
        await ctx.handle.close();
        rmSync(ctx.dir, { recursive: true, force: true });
    });

    async function read(headers: Record<string, string>) {
        const call = { target: 'config', method: 'getBool', args: ['VRCX_old_client', null] };
        return (await post(ctx.origin, '/api/rpc', call, { Authorization: `Bearer ${token}`, ...headers })).body;
    }

    it('answers /api/update-info without a session', async () => {
        const response = await fetch(`${ctx.origin}/api/update-info`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ serverVersion: expect.any(String), release: null });
    });

    it('gives a client that sends no request id the value alone', async () => {
        expect(await read({ 'X-Vrcx-Client': 'old-client-0001' })).toEqual({ ok: true, result: true });
    });

    it('lets the old update button save an unchanged repository field, and nothing else there', async () => {
        const save = async (value: string, headers: Record<string, string>) => {
            const call = { target: 'config', method: 'setString', args: ['VRCX_forkUpdateRepo', value] };
            const auth = { Authorization: `Bearer ${token}`, ...headers };
            return (await post(ctx.origin, '/api/rpc', call, auth)).body.ok;
        };
        const old = { 'X-Vrcx-Client': 'old-client-0001' };
        expect(await save('', old)).toBe(true);
        expect(await save('someone/else', old)).toBe(false);
        expect(await save('', { 'X-Vrcx-Client': 'new-client-0001', 'X-Vrcx-Request': randomUUID() })).toBe(false);
        expect(await ctx.handle.configRepository.getString('VRCX_forkUpdateRepo', null)).toBeNull();
    });

    it('gives a client that sends a request id the value and its version', async () => {
        const headers = { 'X-Vrcx-Client': 'new-client-0001', 'X-Vrcx-Request': randomUUID() };
        expect(await read(headers)).toEqual({ ok: true, result: { value: true, version: expect.any(Number) } });
    });
});
