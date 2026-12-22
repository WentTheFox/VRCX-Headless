/**
 * Contract tests for the node:fetch implementation of `window.WebApi`.
 *
 * Each case pins a behaviour of Dotnet/WebApi.cs that the unmodified
 * `src/services/webapi.js` (and therefore `src/services/request.js`) relies on.
 */
import { createServer } from 'node:http';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CookieStore } from '../src/cookies.ts';
import { callScope, runInScope, Scope } from '../src/db/scopes.ts';
import { AUTH_ROUTE_REFUSAL, buildExecutePolicy, SCHEME_REFUSAL } from '../src/rpc-access.ts';
import { NO_SAVED_PASSWORD, PASSWORD_PLACEHOLDER, redactSavedCredentials } from '../src/saved-credentials.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';
import {
    describeFetchError,
    MAX_CLIENT_RESPONSE_BYTES,
    onClientSignedIn,
    RESPONSE_TOO_LARGE,
    SHARED_REQUEST_TIMEOUT_MS,
    WebApiShim
} from '../src/shims/webapi.ts';
import { asText } from '../../shared/protocol/text.ts';

const recorders = vi.hoisted(() => ({
    users: vi.fn(),
    entities: vi.fn(),
    discordIds: vi.fn(),
    observed: vi.fn()
}));
vi.mock('../src/ingest/rest-observer.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    observeResponse: recorders.observed
}));
vi.mock('../src/user-cache.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    recordFromResponse: recorders.users
}));
vi.mock('../src/entity-cache.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    recordFromResponse: recorders.entities
}));
vi.mock('../src/discord-ids.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    recordFromResponseBody: recorders.discordIds
}));

let server: import('node:http').Server;
let origin: string;
let received: { method: string; url: string; headers: any; body: string }[];
/** Where `/redirect-away` sends a request: another origin. */
let redirectAwayTarget = '';

beforeAll(async () => {
    received = [];
    server = createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            received.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8')
            });

            if (req.url === '/image') {
                res.writeHead(200, { 'Content-Type': 'image/webp' });
                res.end(Buffer.from([1, 2, 3]));
                return;
            }
            if (req.url === '/set-cookie') {
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Set-Cookie': 'auth=token123; Path=/; HttpOnly'
                });
                res.end('{"ok":true}');
                return;
            }
            if (req.url === '/redirect') {
                res.writeHead(302, { Location: '/echo' });
                res.end();
                return;
            }
            if (req.url.startsWith('/redirect-to?')) {
                res.writeHead(302, { Location: new URLSearchParams(req.url.slice('/redirect-to?'.length)).get('to') });
                res.end();
                return;
            }
            if (req.url === '/redirect-away') {
                res.writeHead(302, { Location: redirectAwayTarget });
                res.end();
                return;
            }
            if (req.url === '/large') {
                // Sent without a length, so only counting the body as it arrives can stop it.
                res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
                res.end(Buffer.alloc(MAX_CLIENT_RESPONSE_BYTES + 1));
                return;
            }
            if (req.url === '/boom') {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end('{"error":"nope"}');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

function createShim(): WebApiShim {
    return new WebApiShim({
        cookies: new CookieStore(),
        userAgent: 'VRCX 2026.07.18'
    });
}

describe('WebApiShim', () => {
    it('returns a {Item1, Item2} tuple, not a Promise rejection', async () => {
        const result = await createShim().Execute({ url: `${origin}/echo` });
        expect(result).toEqual({ Item1: 200, Item2: '{"ok":true}' });
    });

    it('reports transport failures as Item1 === -1 with a string message', async () => {
        // src/services/webapi.js does `if (item.Item1 === -1) throw item.Item2`
        // and $throw only formats strings usefully.
        const result = await createShim().Execute({
            url: 'http://127.0.0.1:1/nothing-here'
        });
        expect(result.Item1).toBe(-1);
        expect(typeof result.Item2).toBe('string');
        expect(result.Item2.length).toBeGreaterThan(0);
    });

    it('passes HTTP error statuses through rather than treating them as failures', async () => {
        const result = await createShim().Execute({ url: `${origin}/boom` });
        expect(result).toEqual({ Item1: 500, Item2: '{"error":"nope"}' });
    });

    it('sends the VRCX user agent', async () => {
        await createShim().Execute({ url: `${origin}/echo` });
        expect(received.at(-1).headers['user-agent']).toBe('VRCX 2026.07.18');
    });

    it('identifies as VRCX-Headless with contact info to api.avtrdb.com only', async () => {
        const seen = [];
        vi.stubEnv('AVTRDB_CONTACT', 'https://went.tf#contact');
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            seen.push([asText(url), init.headers['User-Agent']]);
            return new Response('[]');
        });
        try {
            await createShim().Execute({
                url: 'https://api.avtrdb.com/v3/avatar/search/vrcx?authorId=x'
            });
            await createShim().Execute({
                url: 'https://api.vrchat.cloud/api/1/config'
            });
        } finally {
            spy.mockRestore();
            vi.unstubAllEnvs();
        }
        expect(seen[0][1]).toMatch(/^VRCX-Headless\/2026\.07\.18 \(.+\)$/);
        expect(seen[1][1]).toBe('VRCX 2026.07.18');
    });

    it.each([undefined, '', '  ', 'https://example.com#contact'])(
        'does not query api.avtrdb.com without a real AVTRDB_CONTACT (%j)',
        async (contact) => {
            vi.stubEnv('AVTRDB_CONTACT', contact);
            if (contact === undefined) {
                delete process.env.AVTRDB_CONTACT;
            }
            const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]'));
            try {
                const result = await createShim().Execute({
                    url: 'https://api.avtrdb.com/v3/avatar/search/vrcx?authorId=x'
                });
                expect(spy).not.toHaveBeenCalled();
                expect(result.Item1).toBe(-1);
                expect(result.Item2).toMatch(/AVTRDB_CONTACT/);
            } finally {
                spy.mockRestore();
                vi.unstubAllEnvs();
            }
        }
    );

    it('puts Content-Type on the body and leaves other headers alone', async () => {
        await createShim().Execute({
            url: `${origin}/echo`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json;charset=utf-8',
                Authorization: 'Basic abc'
            },
            body: '{"a":1}'
        });

        const last = received.at(-1);
        expect(last.method).toBe('POST');
        expect(last.body).toBe('{"a":1}');
        expect(last.headers['content-type']).toBe('application/json;charset=utf-8');
        expect(last.headers.authorization).toBe('Basic abc');
    });

    it('does not send a body on GET', async () => {
        await createShim().Execute({
            url: `${origin}/echo`,
            method: 'GET',
            body: '{"a":1}'
        });
        expect(received.at(-1).body).toBe('');
    });

    it('returns binary responses as a data: URL with the image/png prefix', async () => {
        // Dotnet/WebApi.cs:468 hardcodes image/png regardless of the real type.
        const result = await createShim().Execute({ url: `${origin}/image` });
        expect(result.Item1).toBe(200);
        expect(result.Item2).toBe(`data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`);
    });

    it('stores cookies from responses and replays them on the next request', async () => {
        const shim = createShim();
        await shim.Execute({ url: `${origin}/set-cookie` });
        await shim.Execute({ url: `${origin}/echo` });
        expect(received.at(-1).headers.cookie).toBe('auth=token123');
    });

    it("saves cookies as a caller of its own, outside the request's scope", async () => {
        const savedIn: (Scope | undefined)[] = [];
        const sql = {
            Execute: async () => [],
            ExecuteJson: async () => '[]',
            ExecuteInsert: async () => 0,
            ExecuteNonQuery: async () => {
                savedIn.push(callScope.getStore());
                return 1;
            }
        };
        const cookies = await new CookieStore().attach(sql);
        savedIn.length = 0;
        const shim = new WebApiShim({ cookies, userAgent: 'VRCX 2026.07.18' });
        const request = new Scope('interactive');
        await runInScope(request, () => shim.Execute({ url: `${origin}/set-cookie` }));
        await vi.waitUntil(() => savedIn.length > 0);
        expect(savedIn[0]).toBeDefined();
        expect(savedIn[0]).not.toBe(request);
        expect(request.tracked).toBe(0);
    });

    it('follows redirects and keeps cookies across the hop', async () => {
        const shim = createShim();
        await shim.Execute({ url: `${origin}/set-cookie` });
        const result = await shim.Execute({ url: `${origin}/redirect` });

        expect(result.Item1).toBe(200);
        expect(received.at(-1).url).toBe('/echo');
        expect(received.at(-1).headers.cookie).toBe('auth=token123');
    });

    it('refuses uploads loudly instead of sending a wrong body', async () => {
        const result = await createShim().Execute({
            url: `${origin}/echo`,
            uploadImage: true,
            imageData: 'AAAA'
        });
        expect(result.Item1).toBe(-1);
        expect(result.Item2).toMatch(/uploadImage is not supported/);
    });

    it('ExecuteJson mirrors the Electron-path shape', async () => {
        const json = await createShim().ExecuteJson(JSON.stringify({ url: `${origin}/echo` }));
        expect(JSON.parse(json)).toEqual({
            status: 200,
            message: '{"ok":true}'
        });
    });
});

describe("the size of a client's answer", () => {
    const clientPolicy = () => ({ checkUrl: () => null, substitutePassword: async () => null });

    it("refuses a client's answer past the limit, without holding all of it", async () => {
        const result = await createShim().Execute({ url: `${origin}/large`, method: 'POST' }, clientPolicy());
        expect(result).toEqual({ Item1: -1, Item2: RESPONSE_TOO_LARGE });
    });

    it("reads the server's own answer whole", async () => {
        const result = await createShim().Execute({ url: `${origin}/large`, method: 'POST' });
        expect(result.Item1).toBe(200);
    });
});

describe('describeFetchError', () => {
    it('surfaces the nested cause behind a bare fetch failed', () => {
        const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        const err = new TypeError('fetch failed', { cause });
        expect(describeFetchError(err)).toBe('fetch failed (ECONNRESET read ECONNRESET)');
    });

    it('flattens AggregateError causes and passes plain errors through', () => {
        const agg = new AggregateError([Object.assign(new Error('x'), { code: 'ETIMEDOUT' })], '');
        expect(describeFetchError(new TypeError('fetch failed', { cause: agg }))).toContain('ETIMEDOUT');
        expect(describeFetchError(new Error('boom'))).toBe('boom');
        expect(describeFetchError('str')).toBe('str');
    });
});

describe('WebApiShim saved-password placeholder', () => {
    // Fixture values only; nothing here is a real account.
    const USERNAME = 'fixture user';
    const STORED_PASSWORD = 'fixture-stored-pw:1';

    let other: import('node:http').Server;
    let otherOrigin: string;
    let otherReceived: { url: string; headers: any }[];

    beforeAll(async () => {
        otherReceived = [];
        other = createServer((req, res) => {
            otherReceived.push({ url: req.url, headers: req.headers });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
        await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', () => resolve()));
        otherOrigin = `http://127.0.0.1:${(other.address() as import('node:net').AddressInfo).port}`;
        redirectAwayTarget = `${otherOrigin}/landed`;
    });

    afterAll(async () => {
        await new Promise((resolve) => other.close(resolve));
    });

    function basic(username: string, password: string): string {
        return `Basic ${btoa(`${encodeURIComponent(username)}:${encodeURIComponent(password)}`)}`;
    }

    function policyFor(expectedOrigin: () => string) {
        return {
            checkUrl: () => null,
            substitutePassword: vi.fn(async (username: string, requestOrigin: string) =>
                username === USERNAME && requestOrigin === expectedOrigin()
                    ? { password: STORED_PASSWORD, userId: 'usr_fixture' }
                    : null
            )
        };
    }

    it("sends the stored password in place of the placeholder to the entry's origin", async () => {
        const policy = policyFor(() => origin);
        const result = await createShim().Execute(
            { url: `${origin}/echo`, headers: { Authorization: basic(USERNAME, PASSWORD_PLACEHOLDER) } },
            policy
        );

        expect(result.Item1).toBe(200);
        expect(received.at(-1).headers.authorization).toBe(basic(USERNAME, STORED_PASSWORD));
        expect(policy.substitutePassword).toHaveBeenCalledWith(USERNAME, origin);
    });

    it('refuses without sending when the server has no password for that account at that origin', async () => {
        const before = otherReceived.length;
        const result = await createShim().Execute(
            { url: `${otherOrigin}/echo`, headers: { Authorization: basic(USERNAME, PASSWORD_PLACEHOLDER) } },
            policyFor(() => origin)
        );

        expect(result).toEqual({ Item1: -1, Item2: NO_SAVED_PASSWORD });
        expect(otherReceived.length).toBe(before);
        // Either would make upstream's relogin delete the saved login.
        expect(result.Item2).not.toContain('Invalid Username/Email or Password');
        expect(result.Item2).not.toContain('401');
    });

    it('drops the substituted header on a hop that leaves the origin', async () => {
        const result = await createShim().Execute(
            { url: `${origin}/redirect-away`, headers: { Authorization: basic(USERNAME, PASSWORD_PLACEHOLDER) } },
            policyFor(() => origin)
        );

        expect(result.Item1).toBe(200);
        expect(otherReceived.at(-1).url).toBe('/landed');
        expect(otherReceived.at(-1).headers.authorization).toBeUndefined();
    });

    it('sends a typed password unchanged', async () => {
        const policy = policyFor(() => origin);
        const typed = basic(USERNAME, 'fixture-typed-pw');
        await createShim().Execute({ url: `${origin}/echo`, headers: { Authorization: typed } }, policy);

        expect(received.at(-1).headers.authorization).toBe(typed);
        expect(policy.substitutePassword).not.toHaveBeenCalled();
    });

    it('with the primary password on, offers the placeholder and answers a click with a failure that keeps the login', async () => {
        // A database from upstream's app with the primary password on: the
        // stored password is ciphertext the server cannot use.
        const storedRaw = JSON.stringify({
            usr_a: {
                user: { id: 'usr_a' },
                loginParams: {
                    username: USERNAME,
                    password: 'fixture-ciphertext',
                    endpoint: `${origin}/api/1`,
                    websocket: ''
                },
                cookies: 'fixture-cookie-blob'
            }
        });
        const configRepository = {
            getBool: async (key: string, fallback: unknown) => (key === 'enablePrimaryPassword' ? true : fallback),
            getString: async () => storedRaw
        };
        const loginParams = JSON.parse(redactSavedCredentials(storedRaw)).usr_a.loginParams;
        // A non-empty password keeps upstream's relogin off the cookie path,
        // whose 401 would delete the saved login.
        expect(loginParams.password).toBe(PASSWORD_PLACEHOLDER);

        const before = received.length;
        const result = await createShim().Execute(
            {
                url: `${loginParams.endpoint}/auth/user`,
                method: 'GET',
                headers: { Authorization: basic(loginParams.username, loginParams.password) }
            },
            buildExecutePolicy(configRepository, { endpointDomain: `${origin}/api/1` })
        );

        expect(result).toEqual({ Item1: -1, Item2: NO_SAVED_PASSWORD });
        expect(received.length).toBe(before);
    });

    it("leaves the server's own calls, which carry no policy, unchanged", async () => {
        const header = basic(USERNAME, PASSWORD_PLACEHOLDER);
        const result = await createShim().Execute({ url: `${origin}/echo`, headers: { Authorization: header } });

        expect(result.Item1).toBe(200);
        expect(received.at(-1).headers.authorization).toBe(header);
    });
});

describe("WebApiShim and the server's session when a client logs in", () => {
    // Fixture values only; nothing here is a real account.
    const USERNAME = 'fixture user';
    const PASSWORD = 'fixture-pw-right';
    const OWNER = 'fixture owner';
    const OWNER_PASSWORD = 'fixture-pw-owner';
    const ACCOUNTS: Record<string, { password: string; id: string }> = {
        [USERNAME]: { password: PASSWORD, id: 'usr_fixture' },
        [OWNER]: { password: OWNER_PASSWORD, id: 'usr_owner' }
    };

    let api: import('node:http').Server;
    let apiOrigin: string;
    /** Whether the fake endpoint asks for a second factor. */
    let twoFactor = false;
    /** The Cookie header of each `auth/user` request the endpoint saw. */
    let authUserCookies: (string | undefined)[];
    let sessions: Map<string, { userId: string; pending: boolean }>;

    const basic = (password: string, username = USERNAME) =>
        `Basic ${btoa(`${encodeURIComponent(username)}:${encodeURIComponent(password)}`)}`;
    /** A client's policy, whose saved logins are the fixture accounts at the fake endpoint. */
    const policy = () => ({
        checkUrl: () => null,
        substitutePassword: async (username: string, requestOrigin: string) =>
            Object.hasOwn(ACCOUNTS, username) && requestOrigin === apiOrigin
                ? { password: ACCOUNTS[username].password, userId: ACCOUNTS[username].id }
                : null
    });

    beforeAll(async () => {
        // Behaves as VRChat does: a session cookie, when sent, decides who
        // auth/user answers for, and the Basic header is then ignored.
        api = createServer((req, res) => {
            const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
                res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
                res.end(JSON.stringify(body));
            };
            const cookies = new Map(
                (req.headers.cookie ?? '')
                    .split(';')
                    .map((part) => part.trim().split('='))
                    .filter(([name]) => name)
                    .map(([name, value]) => [name, value])
            );
            const session = sessions.get(cookies.get('auth'));
            if (req.url === '/api/1/auth') {
                if (!session?.pending) {
                    json(401, {});
                    return;
                }
                session.pending = false;
                json(200, { verified: true }, { 'Set-Cookie': 'twoFactorAuth=fixture-device; Path=/' });
                return;
            }
            if (req.url !== '/api/1/auth/user') {
                json(404, {});
                return;
            }
            authUserCookies.push(req.headers.cookie);
            if (session) {
                json(200, session.pending ? { requiresTwoFactorAuth: ['totp', 'otp'] } : { id: session.userId });
                return;
            }
            const [username, password] = atob((req.headers.authorization ?? '').replace(/^Basic /, ''))
                .split(':')
                .map(decodeURIComponent);
            const account = ACCOUNTS[username];
            if (!account || account.password !== password) {
                json(401, { error: { message: '"Invalid Username/Email or Password"', status_code: 401 } });
                return;
            }
            const token = `authcookie_${sessions.size + 1}`;
            sessions.set(token, { userId: account.id, pending: twoFactor });
            json(200, twoFactor ? { requiresTwoFactorAuth: ['totp', 'otp'] } : { id: account.id }, {
                'Set-Cookie': `auth=${token}; Path=/; HttpOnly`
            });
        });
        await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
        apiOrigin = `http://127.0.0.1:${(api.address() as import('node:net').AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise((resolve) => api.close(resolve));
    });

    beforeEach(() => {
        twoFactor = false;
        authUserCookies = [];
        sessions = new Map();
    });

    const authUser = (shim: WebApiShim, headers: Record<string, string> = {}, asClient = true) =>
        shim.Execute({ url: `${apiOrigin}/api/1/auth/user`, method: 'GET', headers }, asClient ? policy() : undefined);
    const verifyCode = (shim: WebApiShim, asClient = true) =>
        shim.Execute({ url: `${apiOrigin}/api/1/auth`, method: 'POST', body: '{}' }, asClient ? policy() : undefined);
    /** Who the server's own session is signed in as. */
    const jarUser = async (shim: WebApiShim) => JSON.parse((await authUser(shim, {}, false)).Item2).id;

    /** A shim whose jar holds the server's own session, after a login with a second factor. */
    async function serverSignedIn(): Promise<WebApiShim> {
        const shim = createShim();
        twoFactor = true;
        await authUser(shim, { Authorization: basic(OWNER_PASSWORD, OWNER) }, false);
        await verifyCode(shim, false);
        twoFactor = false;
        expect(await jarUser(shim)).toBe('usr_owner');
        return shim;
    }

    it("sends a typed password without the server's session, so a wrong password fails, and keeps that session", async () => {
        const shim = await serverSignedIn();

        const result = await authUser(shim, { Authorization: basic('x', OWNER) });

        expect(result.Item1).toBe(401);
        expect(authUserCookies.at(-1) ?? '').not.toMatch(/\b(auth|twoFactorAuth)=/);
        expect(await jarUser(shim)).toBe('usr_owner');
    });

    it('adds an account while signed in as another: a typed login switches the session', async () => {
        const shim = await serverSignedIn();

        const result = await authUser(shim, { Authorization: basic(PASSWORD) });

        expect(JSON.parse(result.Item2).id).toBe('usr_fixture');
        expect(await jarUser(shim)).toBe('usr_fixture');
    });

    it("tells its listeners when a client's auth/user succeeds, so a signed-out server can restore at once", async () => {
        const signedIn = vi.fn();
        const stop = onClientSignedIn(signedIn);
        try {
            const shim = createShim();
            await authUser(shim, { Authorization: basic(OWNER_PASSWORD, OWNER) }, false);
            expect(signedIn).not.toHaveBeenCalled();
            await runAsRpcClient('client-aaaa', () => authUser(shim, { Authorization: basic('x') }));
            expect(signedIn).not.toHaveBeenCalled();
            await runAsRpcClient('client-aaaa', () => authUser(shim, { Authorization: basic(PASSWORD) }));
            expect(signedIn).toHaveBeenCalledTimes(1);
            // The jar was the owner's session, so this login switched accounts.
            expect(signedIn).toHaveBeenCalledWith({ origin: apiOrigin, id: 'usr_fixture', switched: true });
        } finally {
            stop();
        }
    });

    it('marks a login that changes the session cookie to another account as switched, but not an ordinary read', async () => {
        const signedIn = vi.fn();
        const stop = onClientSignedIn(signedIn);
        try {
            const shim = await serverSignedIn();
            // A read with the session cookie intact is not an account switch.
            await runAsRpcClient('client-aaaa', () => authUser(shim));
            expect(signedIn).toHaveBeenLastCalledWith({ origin: apiOrigin, id: 'usr_owner' });
            // A saved-account click drops the session cookie, gets a new one and answers with another account.
            await runAsRpcClient('client-aaaa', () => authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER) }));
            expect(signedIn).toHaveBeenLastCalledWith({
                origin: apiOrigin,
                id: 'usr_fixture',
                switched: true
            });
        } finally {
            stop();
        }
    });

    it('adds an account that asks for a second factor', async () => {
        const shim = await serverSignedIn();
        twoFactor = true;

        await authUser(shim, { Authorization: basic(PASSWORD) });
        expect((await verifyCode(shim)).Item1).toBe(200);

        expect(JSON.parse((await authUser(shim)).Item2).id).toBe('usr_fixture');
        expect(await jarUser(shim)).toBe('usr_fixture');
    });

    it("switches to another saved account on a click, keeping the device's two-factor cookie", async () => {
        const shim = await serverSignedIn();

        const result = await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER) });

        expect(JSON.parse(result.Item2).id).toBe('usr_fixture');
        expect(authUserCookies.at(-1)).toMatch(/\btwoFactorAuth=fixture-device\b/);
        expect(authUserCookies.at(-1)).not.toMatch(/\bauth=/);
        expect(await jarUser(shim)).toBe('usr_fixture');
    });

    it('switches back again on a second click', async () => {
        const shim = await serverSignedIn();
        await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER) });

        const result = await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER, OWNER) });

        expect(JSON.parse(result.Item2).id).toBe('usr_owner');
        expect(await jarUser(shim)).toBe('usr_owner');
    });

    it('keeps the session on a click of the account it already belongs to', async () => {
        const shim = await serverSignedIn();
        const before = sessions.size;

        const result = await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER, OWNER) });

        expect(JSON.parse(result.Item2).id).toBe('usr_owner');
        expect(authUserCookies.at(-1)).toMatch(/\bauth=/);
        expect(sessions.size).toBe(before);
    });

    it("sends a click without the session while the jar's account is not known", async () => {
        const shim = await serverSignedIn();
        // As after a restart: the jar is restored, no answer has named its user yet.
        shim.SetCookies(shim.GetCookies());

        await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER, OWNER) });

        expect(authUserCookies.at(-1)).not.toMatch(/\bauth=/);
        expect(await jarUser(shim)).toBe('usr_owner');
    });

    it('sends a click without the session once VRChat has ended it', async () => {
        const shim = await serverSignedIn();
        sessions.clear();
        expect((await authUser(shim, {}, false)).Item1).toBe(401);

        const result = await authUser(shim, { Authorization: basic(PASSWORD_PLACEHOLDER, OWNER) });

        expect(authUserCookies.at(-1)).not.toMatch(/\bauth=/);
        expect(JSON.parse(result.Item2).id).toBe('usr_owner');
        expect(await jarUser(shim)).toBe('usr_owner');
    });

    it("drops a client's own Cookie header, in any case, and sends the jar's", async () => {
        const shim = await serverSignedIn();

        for (const name of ['Cookie', 'cookie', 'COOKIE']) {
            const result = await authUser(shim, { [name]: 'auth=authcookie_forged' });
            expect(JSON.parse(result.Item2).id).toBe('usr_owner');
            expect(authUserCookies.at(-1)).not.toContain('authcookie_forged');
        }
    });
});

describe("WebApiShim and VRChat's pipeline token route", () => {
    const policy = () => buildExecutePolicy({}, { endpointDomain: 'https://api.vrchat.cloud/api/1' });

    it.each(['/api/1/auth', '/api/1/auth/', '/api/1/%61uth', '/API/1/AUTH', '/api/1//auth'])(
        "refuses a client's redirect to %s without following it",
        async (target) => {
            const before = received.length;
            const result = await createShim().Execute(
                { url: `${origin}/redirect-to?to=${encodeURIComponent(target)}`, method: 'GET' },
                policy()
            );

            expect(result).toEqual({ Item1: -1, Item2: AUTH_ROUTE_REFUSAL });
            expect(received.slice(before).map((request) => request.url)).toEqual([
                `/redirect-to?to=${encodeURIComponent(target)}`
            ]);
        }
    );

    it('refuses a first hop to the route with a method the server does not answer', async () => {
        const before = received.length;
        const result = await createShim().Execute({ url: `${origin}/api/1/auth`, method: 'POST', body: '' }, policy());

        expect(result).toEqual({ Item1: -1, Item2: AUTH_ROUTE_REFUSAL });
        expect(received.length).toBe(before);
    });

    it("follows the same redirect for the server's own calls", async () => {
        const result = await createShim().Execute({ url: `${origin}/redirect-to?to=%2Fapi%2F1%2Fauth` });

        expect(result.Item1).toBe(200);
        expect(received.at(-1).url).toBe('/api/1/auth');
    });
});

describe("WebApiShim and a client's URLs", () => {
    let port: number;
    let otherPort: number;
    let otherServer: import('node:http').Server;
    let otherReceived: { url: string; headers: any }[];

    const clientPolicy = () => buildExecutePolicy({}, { endpointDomain: 'https://api.vrchat.cloud/api/1' });

    beforeAll(async () => {
        port = Number(new URL(origin).port);
        otherReceived = [];
        otherServer = createServer((req, res) => {
            otherReceived.push({ url: req.url, headers: req.headers });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"other":true}');
        });
        await new Promise<void>((done) => otherServer.listen(0, '127.0.0.1', () => done()));
        otherPort = (otherServer.address() as import('node:net').AddressInfo).port;
    });

    afterAll(async () => {
        await new Promise((done) => otherServer.close(done));
    });

    it.each(['ftp://127.0.0.1/file', 'file:///etc/passwd', 'data:text/plain,hi', 'not a url'])(
        'refuses a non-http URL: %s',
        async (url) => {
            const result = await createShim().Execute({ url }, clientPolicy());
            expect(result).toEqual({ Item1: -1, Item2: SCHEME_REFUSAL });
        }
    );

    it('refuses a redirect to a non-http URL without following it', async () => {
        const before = received.length;
        const result = await createShim().Execute(
            { url: `http://127.0.0.1:${port}/redirect-to?to=${encodeURIComponent('file:///etc/passwd')}` },
            clientPolicy()
        );
        expect(result).toEqual({ Item1: -1, Item2: SCHEME_REFUSAL });
        expect(received.length).toBe(before + 1);
    });

    it('reaches another loopback port', async () => {
        const result = await createShim().Execute({ url: `http://127.0.0.1:${otherPort}/models` }, clientPolicy());
        expect(result).toEqual({ Item1: 200, Item2: '{"other":true}' });
    });

    it('sends the cookie jar only to hosts it matches: a redirect to another host carries no Cookie', async () => {
        const shim = new WebApiShim({ cookies: new CookieStore(), userAgent: 'VRCX 2026.07.18' });
        const policy = clientPolicy();
        await shim.Execute({ url: `http://127.0.0.1:${port}/set-cookie` }, policy);
        await shim.Execute({ url: `http://127.0.0.1:${port}/echo` }, policy);
        expect(received.at(-1).headers.cookie).toContain('auth=token123');

        const result = await shim.Execute(
            {
                url: `http://127.0.0.1:${port}/redirect-to?to=${encodeURIComponent(`http://localhost:${otherPort}/landed`)}`
            },
            policy
        );
        expect(result.Item1).toBe(200);
        expect(received.at(-1).headers.cookie).toContain('auth=token123');
        expect(otherReceived.at(-1)).toMatchObject({ url: '/landed' });
        expect(otherReceived.at(-1).headers.cookie).toBeUndefined();
    });
});

describe('WebApiShim caches learn from the VRChat API only', () => {
    const USER_ID = 'usr_00000000-0000-4000-8000-000000000001';
    const userBody = JSON.stringify({ id: USER_ID, displayName: 'Planted', discordId: '123456789012345678' });
    let vrchat: import('node:http').Server;
    let vrchatOrigin: string;
    let elsewhere: import('node:http').Server;
    let elsewhereOrigin: string;
    let savedDebug: unknown;

    /** Serves a user at `/api/1/users/…` and redirects `/api/1/redirect-to?to=…`. */
    function fakeApi() {
        return createServer((req, res) => {
            if (req.url.startsWith('/api/1/redirect-to?')) {
                res.writeHead(302, { Location: new URLSearchParams(req.url.split('?')[1]).get('to') });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(req.url.startsWith('/api/1/users/') ? userBody : '{}');
        });
    }

    async function listen(target: import('node:http').Server): Promise<string> {
        await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()));
        return `http://127.0.0.1:${(target.address() as import('node:net').AddressInfo).port}`;
    }

    function recorded(): number {
        return (
            recorders.users.mock.calls.length +
            recorders.entities.mock.calls.length +
            recorders.discordIds.mock.calls.length
        );
    }

    beforeAll(async () => {
        vrchat = fakeApi();
        elsewhere = fakeApi();
        vrchatOrigin = await listen(vrchat);
        elsewhereOrigin = await listen(elsewhere);
        savedDebug = globalThis.$debug;
        // The server's API endpoint, as upstream's AppDebug publishes it.
        globalThis.$debug = { endpointDomain: `${vrchatOrigin}/api/1` };
    });

    afterAll(async () => {
        globalThis.$debug = savedDebug;
        await new Promise((resolve) => vrchat.close(resolve));
        await new Promise((resolve) => elsewhere.close(resolve));
    });

    beforeEach(() => {
        recorders.users.mockClear();
        recorders.entities.mockClear();
        recorders.discordIds.mockClear();
    });

    it('records a plain VRChat response in all three', async () => {
        const url = `${vrchatOrigin}/api/1/users/${USER_ID}`;
        const result = await createShim().Execute({ url, method: 'GET' });

        expect(result).toEqual({ Item1: 200, Item2: userBody });
        expect(recorders.users).toHaveBeenCalledWith(expect.objectContaining({ url }), result);
        expect(recorders.entities).toHaveBeenCalledWith(expect.objectContaining({ url }), result);
        expect(recorders.discordIds).toHaveBeenCalledWith(userBody);
    });

    it("records as a caller of its own, outside the request's scope", async () => {
        const scopes: (Scope | undefined)[] = [];
        recorders.users.mockImplementationOnce(() => void scopes.push(callScope.getStore()));
        const request = new Scope('interactive');
        await runInScope(request, () =>
            createShim().Execute({ url: `${vrchatOrigin}/api/1/users/${USER_ID}`, method: 'GET' })
        );
        expect(scopes).toHaveLength(1);
        expect(scopes[0]).toBeDefined();
        expect(scopes[0]).not.toBe(request);
    });

    it("classifies the URL fetched after a redirect within VRChat's origin, not the one asked for", async () => {
        const fetched = `${vrchatOrigin}/api/1/users/${USER_ID}`;
        await createShim().Execute({
            url: `${vrchatOrigin}/api/1/redirect-to?to=${encodeURIComponent(`/api/1/users/${USER_ID}`)}`,
            method: 'GET'
        });

        expect(recorders.users).toHaveBeenCalledWith(expect.objectContaining({ url: fetched }), expect.anything());
    });

    it('stores nothing from another host', async () => {
        const result = await createShim().Execute({ url: `${elsewhereOrigin}/api/1/users/${USER_ID}`, method: 'GET' });

        expect(result.Item2).toBe(userBody);
        expect(recorded()).toBe(0);
    });

    it('stores nothing from a VRChat URL redirected to another host', async () => {
        const result = await createShim().Execute({
            url: `${vrchatOrigin}/api/1/redirect-to?to=${encodeURIComponent(`${elsewhereOrigin}/api/1/users/${USER_ID}`)}`,
            method: 'GET'
        });

        expect(result.Item2).toBe(userBody);
        expect(recorded()).toBe(0);
    });

    it('stores nothing from another host that redirected back to VRChat', async () => {
        const result = await createShim().Execute({
            url: `${elsewhereOrigin}/api/1/redirect-to?to=${encodeURIComponent(`${vrchatOrigin}/api/1/users/${USER_ID}`)}`,
            method: 'GET'
        });

        expect(result.Item2).toBe(userBody);
        expect(recorded()).toBe(0);
    });

    it("applies the same rule to a client's request", async () => {
        const policy = buildExecutePolicy({}, { endpointDomain: `${vrchatOrigin}/api/1` });

        await createShim().Execute({ url: `${elsewhereOrigin}/api/1/users/${USER_ID}`, method: 'GET' }, policy);
        expect(recorded()).toBe(0);

        await createShim().Execute({ url: `${vrchatOrigin}/api/1/users/${USER_ID}`, method: 'GET' }, policy);
        expect(recorders.users).toHaveBeenCalledTimes(1);
        expect(recorders.discordIds).toHaveBeenCalledTimes(1);
    });
});

describe('WebApiShim shares identical GETs in flight', () => {
    let slow: import('node:http').Server;
    let slowOrigin: string;
    let hits: { method: string; url: string }[];
    let release: () => void;
    let gate: Promise<void>;

    beforeAll(async () => {
        slow = createServer((req, res) => {
            hits.push({ method: req.method, url: req.url });
            req.resume();
            void gate.then(() => {
                if (req.url === '/redirect-to-auth') {
                    res.writeHead(302, { Location: '/api/1/auth' });
                    res.end();
                    return;
                }
                if (req.url === '/hang') {
                    return;
                }
                if (req.url === '/destroy') {
                    res.destroy();
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ n: hits.length }));
            });
        });
        await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', () => resolve()));
        slowOrigin = `http://127.0.0.1:${(slow.address() as import('node:net').AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise((resolve) => slow.close(resolve));
    });

    beforeEach(() => {
        hits = [];
        gate = new Promise((resolve) => {
            release = resolve;
        });
    });

    /** Waits until the server has seen `count` requests, so none is still on its way. */
    async function waitForHits(count: number) {
        for (let i = 0; i < 200 && hits.length < count; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }

    it('makes one fetch for two concurrent identical GETs, the server and a client, and answers both', async () => {
        const shim = createShim();
        const policy = buildExecutePolicy({}, { endpointDomain: `${slowOrigin}/api/1` });
        const first = shim.Execute({ url: `${slowOrigin}/shared`, method: 'GET', headers: { 'X-A': '1' } });
        const second = runAsRpcClient('desk-0001', () =>
            shim.Execute({ url: `${slowOrigin}/shared`, method: 'GET', headers: { 'x-a': '1' } }, policy)
        );
        await waitForHits(1);
        release();
        const [a, b] = await Promise.all([first, second]);
        expect(hits).toHaveLength(1);
        expect(a).toEqual({ Item1: 200, Item2: '{"n":1}' });
        expect(b).toEqual(a);
    });

    it('fetches again once the shared request has settled', async () => {
        const shim = createShim();
        release();
        await shim.Execute({ url: `${slowOrigin}/again`, method: 'GET' });
        await shim.Execute({ url: `${slowOrigin}/again`, method: 'GET' });
        expect(hits).toHaveLength(2);
    });

    it('never shares a POST, or GETs that differ in URL or headers', async () => {
        const shim = createShim();
        const calls = [
            shim.Execute({ url: `${slowOrigin}/post`, method: 'POST', body: '{}' }),
            shim.Execute({ url: `${slowOrigin}/post`, method: 'POST', body: '{}' }),
            shim.Execute({ url: `${slowOrigin}/a`, method: 'GET' }),
            shim.Execute({ url: `${slowOrigin}/b`, method: 'GET' }),
            shim.Execute({ url: `${slowOrigin}/a`, method: 'GET', headers: { 'X-A': '2' } })
        ];
        await waitForHits(5);
        release();
        await Promise.all(calls);
        expect(hits).toHaveLength(5);
    });

    it('never shares a login', async () => {
        const shim = createShim();
        const login = { url: `${slowOrigin}/login`, method: 'GET', headers: { Authorization: 'Basic eDp5' } };
        const calls = [shim.Execute(login), shim.Execute(login)];
        await waitForHits(2);
        release();
        await Promise.all(calls);
        expect(hits).toHaveLength(2);
    });

    it('gives a failure to every caller that shared the request', async () => {
        const shim = createShim();
        const calls = [
            shim.Execute({ url: `${slowOrigin}/destroy`, method: 'GET' }),
            shim.Execute({ url: `${slowOrigin}/destroy`, method: 'GET' })
        ];
        await waitForHits(1);
        release();
        const [a, b] = await Promise.all(calls);
        expect(hits).toHaveLength(1);
        expect(a.Item1).toBe(-1);
        expect(b).toEqual(a);
    });

    it('holds a joining client to its policy on every hop the shared request took', async () => {
        const shim = createShim();
        const policy = buildExecutePolicy({}, { endpointDomain: `${slowOrigin}/api/1` });
        const ownCall = shim.Execute({ url: `${slowOrigin}/redirect-to-auth`, method: 'GET' });
        const client = runAsRpcClient('desk-0001', () =>
            shim.Execute({ url: `${slowOrigin}/redirect-to-auth`, method: 'GET' }, policy)
        );
        await waitForHits(1);
        release();
        expect((await ownCall).Item1).toBe(200);
        expect(await client).toEqual({ Item1: -1, Item2: AUTH_ROUTE_REFUSAL });
    });

    it("sends the server's own request when a client's policy stopped the one it joined", async () => {
        const shim = createShim();
        const policy = buildExecutePolicy({}, { endpointDomain: `${slowOrigin}/api/1` });
        const client = runAsRpcClient('desk-0001', () =>
            shim.Execute({ url: `${slowOrigin}/redirect-to-auth`, method: 'GET' }, policy)
        );
        await waitForHits(1);
        const ownCall = shim.Execute({ url: `${slowOrigin}/redirect-to-auth`, method: 'GET' });
        release();
        expect(await client).toEqual({ Item1: -1, Item2: AUTH_ROUTE_REFUSAL });
        expect((await ownCall).Item1).toBe(200);
    });

    it('gives up on a shared request that takes too long, for every caller', async () => {
        const shim = createShim();
        const timeout = new AbortController();
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
        try {
            const calls = [
                shim.Execute({ url: `${slowOrigin}/hang`, method: 'GET' }),
                shim.Execute({ url: `${slowOrigin}/hang`, method: 'GET' })
            ];
            await waitForHits(1);
            release();
            expect(timeoutSpy).toHaveBeenCalledWith(SHARED_REQUEST_TIMEOUT_MS);
            timeout.abort(new DOMException('timed out', 'TimeoutError'));
            const [a, b] = await Promise.all(calls);
            expect(a.Item1).toBe(-1);
            expect(b).toEqual(a);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it("tells the observer when the server's own call joined a client's request", async () => {
        const saved = globalThis.$debug;
        globalThis.$debug = { endpointDomain: `${slowOrigin}/api/1` };
        recorders.observed.mockClear();
        try {
            const shim = createShim();
            const policy = buildExecutePolicy({}, { endpointDomain: `${slowOrigin}/api/1` });
            const url = `${slowOrigin}/api/1/users/usr_joined`;
            const client = runAsRpcClient('desk-0001', () => shim.Execute({ url, method: 'GET' }, policy));
            await waitForHits(1);
            const ownCall = shim.Execute({ url, method: 'GET' });
            release();
            await Promise.all([client, ownCall]);
            expect(recorders.observed).toHaveBeenCalledTimes(1);
            expect(recorders.observed.mock.calls[0][4].serverApplies()).toBe(true);

            // Alone, the client's answer is the observer's to apply.
            gate = Promise.resolve();
            await runAsRpcClient('desk-0001', () => shim.Execute({ url, method: 'GET' }, policy));
            expect(recorders.observed.mock.calls[1][4].serverApplies()).toBe(false);
        } finally {
            globalThis.$debug = saved;
        }
    });

    it("still holds a joining client to its own policy's refusals", async () => {
        const shim = createShim();
        const policy = buildExecutePolicy({}, { endpointDomain: `${slowOrigin}/api/1` });
        const ownCall = shim.Execute({ url: `${slowOrigin}/api/1/auth`, method: 'GET' });
        const client = await shim.Execute({ url: `${slowOrigin}/api/1/auth`, method: 'GET' }, policy);
        expect(client.Item1).toBe(-1);
        release();
        await ownCall;
    });
});
