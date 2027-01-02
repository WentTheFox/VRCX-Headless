/**
 * `server/src/oidc.ts` and its routes in `http-server.js`, against a stand-in
 * OpenID Connect provider (discovery, PKCE-checking token endpoint, device
 * grant, userinfo) and the real HTTP server.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { loadOidcConfig, resetOidcState } from '../src/oidc.ts';
import { generateTotpSecret } from '../src/totp.ts';

const CLIENT_ID = 'vrcx-client';

/** A just-enough provider; `state` is what a test changes between calls. */
async function startProvider() {
    const state = {
        groups: ['vrcx'],
        challenge: null as string | null,
        devicePolls: 0,
        deviceDecision: 'ok' as 'ok' | 'denied'
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
            const form = new URLSearchParams(raw);
            const json = (status, body) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(body));
            };
            const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
            if (url.pathname === '/.well-known/openid-configuration') {
                return json(200, {
                    issuer: base,
                    authorization_endpoint: `${base}/authorize`,
                    token_endpoint: `${base}/token`,
                    userinfo_endpoint: `${base}/userinfo`,
                    device_authorization_endpoint: `${base}/device`
                });
            }
            if (url.pathname === '/token') {
                if (form.get('client_id') !== CLIENT_ID) {
                    return json(400, { error: 'invalid_client' });
                }
                if (form.get('grant_type') === 'authorization_code') {
                    const expected = crypto
                        .createHash('sha256')
                        .update(form.get('code_verifier') ?? '')
                        .digest('base64url');
                    if (form.get('code') !== 'good-code' || expected !== state.challenge) {
                        return json(400, { error: 'invalid_grant' });
                    }
                    return json(200, { access_token: 'at-1', token_type: 'Bearer' });
                }
                if (form.get('device_code') === 'dev-1') {
                    state.devicePolls += 1;
                    if (state.deviceDecision === 'denied') {
                        return json(400, { error: 'access_denied' });
                    }
                    return state.devicePolls < 2
                        ? json(400, { error: 'authorization_pending' })
                        : json(200, { access_token: 'at-1', token_type: 'Bearer' });
                }
                return json(400, { error: 'invalid_grant' });
            }
            if (url.pathname === '/device') {
                return json(200, {
                    device_code: 'dev-1',
                    user_code: 'ABCD-1234',
                    verification_uri: `${base}/device-page`,
                    verification_uri_complete: `${base}/device-page?code=ABCD-1234`,
                    interval: 1,
                    expires_in: 60
                });
            }
            if (url.pathname === '/userinfo') {
                if (req.headers.authorization !== 'Bearer at-1') {
                    return json(401, { error: 'invalid_token' });
                }
                return json(200, {
                    sub: 'u1',
                    preferred_username: 'wentthefox',
                    groups: state.groups
                });
            }
            return json(404, {});
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, state, origin: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}` };
}

describe('loadOidcConfig', () => {
    it('is off when nothing is set', () => {
        expect(loadOidcConfig({})).toBeNull();
    });

    it('refuses a half-configured setup instead of silently being off', () => {
        expect(() => loadOidcConfig({ VRCX_OIDC_ISSUER: 'https://id.example' })).toThrow(/all set/);
    });

    it('trims trailing slashes', () => {
        expect(
            loadOidcConfig({
                VRCX_OIDC_ISSUER: 'https://id.example/',
                VRCX_OIDC_CLIENT_ID: 'c',
                VRCX_OIDC_REDIRECT_BASE: 'https://vrcx.example/',
                VRCX_OIDC_GROUP: ' vrcx '
            })
        ).toEqual({
            issuer: 'https://id.example',
            clientId: 'c',
            redirectBase: 'https://vrcx.example',
            group: 'vrcx',
            name: 'single sign-on'
        });
    });
});

describe('provider sign-in routes', () => {
    let provider: Awaited<ReturnType<typeof startProvider>>;
    let app: { server: http.Server; origin: string };
    let appWithoutOidc: { server: http.Server; origin: string };

    async function startApp(oidc) {
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-oidc-'));
        const handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
        await setServerTotp(handle, generateTotpSecret());
        const { server } = await createHttpServer(handle, { oidc });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        return { server, origin: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}` };
    }

    beforeAll(async () => {
        provider = await startProvider();
        app = await startApp({
            issuer: provider.origin,
            clientId: CLIENT_ID,
            redirectBase: 'https://vrcx.example',
            group: 'vrcx',
            name: 'Pocket ID'
        });
        appWithoutOidc = await startApp(null);
    });

    afterAll(() => {
        provider.server.close();
        app.server.close();
        appWithoutOidc.server.close();
    });

    beforeEach(() => {
        resetOidcState();
        provider.state.groups = ['vrcx'];
        provider.state.devicePolls = 0;
        provider.state.deviceDecision = 'ok';
    });

    const noRedirect = { redirect: 'manual' as const };

    /** Starts a browser login; returns what the provider would be sent and the state cookie. */
    async function startWeb() {
        const response = await fetch(`${app.origin}/api/web/oidc/start`, noRedirect);
        const target = new URL(response.headers.get('location'));
        provider.state.challenge = target.searchParams.get('code_challenge');
        return {
            response,
            target,
            stateCookie: response.headers.get('set-cookie').split(';')[0]
        };
    }

    it('reports whether it is enabled', async () => {
        expect(await (await fetch(`${app.origin}/api/oidc/config`)).json()).toEqual({
            ok: true,
            enabled: true,
            totp: false,
            name: 'Pocket ID'
        });
        expect(await (await fetch(`${appWithoutOidc.origin}/api/oidc/config`)).json()).toEqual({
            ok: true,
            enabled: false,
            totp: true
        });
    });

    it('replaces the code: every TOTP route is closed while it is on', async () => {
        const post = (origin, p) =>
            fetch(`${origin}${p}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: '123456', secret: 'X' })
            });
        for (const p of ['/api/login', '/api/web/login', '/api/totp/confirm', '/api/web/totp/confirm']) {
            expect((await post(app.origin, p)).status, p).toBe(404);
        }
        // Both clients read this 403 as "nothing to enroll, just log in".
        expect((await post(app.origin, '/api/totp/setup')).status).toBe(403);
        // ...and without a provider the same routes are still there.
        expect((await post(appWithoutOidc.origin, '/api/login')).status).toBe(401);
    });

    it('404s every other route when it is off', async () => {
        for (const p of ['/api/web/oidc/start', '/api/web/oidc/callback']) {
            expect((await fetch(`${appWithoutOidc.origin}${p}`, noRedirect)).status).toBe(404);
        }
        const post = await fetch(`${appWithoutOidc.origin}/api/oidc/device/start`, {
            method: 'POST'
        });
        expect(post.status).toBe(404);
    });

    it('sends the browser to the provider with PKCE and a bound state', async () => {
        const { response, target, stateCookie } = await startWeb();
        expect(response.status).toBe(302);
        expect(target.origin).toBe(provider.origin);
        expect(target.pathname).toBe('/authorize');
        expect(target.searchParams.get('client_id')).toBe(CLIENT_ID);
        expect(target.searchParams.get('code_challenge_method')).toBe('S256');
        expect(target.searchParams.get('redirect_uri')).toBe('https://vrcx.example/api/web/oidc/callback');
        expect(stateCookie).toBe(`vrcx_oidc_state=${target.searchParams.get('state')}`);
        expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Lax/);
    });

    it('signs in a group member and mints a working session cookie', async () => {
        const { target, stateCookie } = await startWeb();
        const callback = await fetch(
            `${app.origin}/api/web/oidc/callback?code=good-code&state=${target.searchParams.get('state')}`,
            { ...noRedirect, headers: { Cookie: stateCookie } }
        );
        expect(callback.status).toBe(302);
        expect(callback.headers.get('location')).toBe('/');
        const cookies = callback.headers.getSetCookie();
        const session = cookies.find((c) => c.startsWith('vrcx_session='));
        expect(session).toMatch(/HttpOnly; SameSite=Strict/);
        expect(cookies.some((c) => c.startsWith('vrcx_oidc_state=;'))).toBe(true);

        const refresh = await fetch(`${app.origin}/api/web/session/refresh`, {
            method: 'POST',
            headers: { Cookie: session.split(';')[0], Origin: app.origin }
        });
        expect(refresh.status).toBe(200);
    });

    it('refuses a callback whose state does not match the browser cookie', async () => {
        const { target } = await startWeb();
        const callback = await fetch(
            `${app.origin}/api/web/oidc/callback?code=good-code&state=${target.searchParams.get('state')}`,
            { ...noRedirect, headers: { Cookie: 'vrcx_oidc_state=other' } }
        );
        expect(callback.status).toBe(400);
        expect(callback.headers.getSetCookie().some((c) => c.startsWith('vrcx_session='))).toBe(false);
    });

    it('refuses a state that is used twice', async () => {
        const { target, stateCookie } = await startWeb();
        const url = `${app.origin}/api/web/oidc/callback?code=good-code&state=${target.searchParams.get('state')}`;
        const init = { ...noRedirect, headers: { Cookie: stateCookie } };
        expect((await fetch(url, init)).status).toBe(302);
        expect((await fetch(url, init)).status).toBe(400);
    });

    it('refuses someone outside the group', async () => {
        provider.state.groups = ['other'];
        const { target, stateCookie } = await startWeb();
        const callback = await fetch(
            `${app.origin}/api/web/oidc/callback?code=good-code&state=${target.searchParams.get('state')}`,
            { ...noRedirect, headers: { Cookie: stateCookie } }
        );
        expect(callback.status).toBe(403);
        expect(callback.headers.getSetCookie().some((c) => c.startsWith('vrcx_session='))).toBe(false);
    });

    it('refuses a code redeemed with the wrong PKCE verifier', async () => {
        const { target, stateCookie } = await startWeb();
        provider.state.challenge = 'something-else';
        const callback = await fetch(
            `${app.origin}/api/web/oidc/callback?code=good-code&state=${target.searchParams.get('state')}`,
            { ...noRedirect, headers: { Cookie: stateCookie } }
        );
        expect(callback.status).toBe(400);
    });

    it('does a device login for the desktop agent', async () => {
        const post = (p, body) =>
            fetch(`${app.origin}${p}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            }).then(async (r) => ({ status: r.status, body: await r.json() }));

        const started = await post('/api/oidc/device/start', {});
        expect(started.body).toMatchObject({
            ok: true,
            deviceCode: 'dev-1',
            userCode: 'ABCD-1234',
            verificationUriComplete: `${provider.origin}/device-page?code=ABCD-1234`
        });

        const pending = await post('/api/oidc/device/poll', { deviceCode: 'dev-1' });
        expect(pending.body).toEqual({ ok: true, status: 'pending' });

        const done = await post('/api/oidc/device/poll', { deviceCode: 'dev-1' });
        expect(done.body).toMatchObject({ ok: true, status: 'ok' });
        const refresh = await fetch(`${app.origin}/api/web/session/refresh`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${done.body.token}` }
        });
        expect(refresh.status).toBe(200);
    });

    it('does not relay device codes it did not hand out', async () => {
        const response = await fetch(`${app.origin}/api/oidc/device/poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceCode: 'dev-1' })
        });
        expect(response.status).toBe(400);
        expect(provider.state.devicePolls).toBe(0);
    });

    it('refuses a device login the user denied, or from outside the group', async () => {
        const start = () => fetch(`${app.origin}/api/oidc/device/start`, { method: 'POST' });
        const poll = () =>
            fetch(`${app.origin}/api/oidc/device/poll`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deviceCode: 'dev-1' })
            });

        await start();
        provider.state.deviceDecision = 'denied';
        expect((await poll()).status).toBe(400);

        resetOidcState();
        provider.state.deviceDecision = 'ok';
        provider.state.devicePolls = 1;
        provider.state.groups = ['other'];
        await start();
        const outside = await poll();
        expect(outside.status).toBe(403);
        expect((await outside.json()).token).toBeUndefined();
    });
});
