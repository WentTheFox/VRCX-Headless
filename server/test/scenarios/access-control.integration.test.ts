/**
 * What a signed-in client may ask of the server, end to end against the real
 * `serve`: the RPC allow-lists and the one config read path (S36), the
 * origin check and session revocation (S37), the SQL injection guards on the
 * `db` target (S42), saved logins whose password stays on the server (S43),
 * and the update repository only the operator chooses (S44).
 *
 * One server serves S36, S42 and S44's refusal; S37 restarts its own, S43
 * switches its server's account, and S44 starts two more with the operator's
 * settings.
 */
import { DatabaseSync } from 'node:sqlite';

import { expect } from 'vitest';

import { DEFAULT_FORK_REPO } from '../../src/update-release.ts';
import { PASSWORD_PLACEHOLDER } from '../../src/saved-credentials.ts';
import { generateTotpCode } from '../../src/totp.ts';
import { fakeFriend, rawRequest, waitFor, type FakeRequest, type ServerUnderTest } from '../harness/index.ts';
import { scenario } from './scenario.ts';
import { scenarioServer, seedAvatarHistory, syncWhenReady, waitForSignedIn } from './setup.ts';

const FRIEND = fakeFriend(1, { state: 'offline', location: 'offline' });

const world = scenarioServer({ fake: { friends: [FRIEND] }, env: { VRCX_API_ENABLED: '1' } });

/** Another user's id, which this server has never confirmed. */
const OTHER_USER = 'usr_00000000-0000-4000-8000-0000000000ff';

/** A cookie request as a page on `origin` sends it, with the browser's own `Sec-Fetch-Site`. */
function cookieHeaders(cookie: string, origin: string | null, fetchSite: string | null): Record<string, string> {
    return {
        Cookie: cookie,
        ...(origin ? { Origin: origin } : {}),
        ...(fetchSite ? { 'Sec-Fetch-Site': fetchSite } : {})
    };
}

function sessionCookie(setCookie: string | string[] | undefined): string {
    const pair = [setCookie ?? []]
        .flat()
        .map((value) => value.split(';')[0])
        .find((value) => value.startsWith('vrcx_session='));
    if (!pair) {
        throw new Error('No session cookie in the reply');
    }
    return pair;
}

async function bearerToken(server: ServerUnderTest): Promise<string> {
    const reply = await rawRequest(server.origin, 'POST', '/api/login', {
        headers: { 'Content-Type': 'application/json' },
        body: { code: generateTotpCode(server.totpSecret) }
    });
    expect(reply.status).toBe(200);
    return JSON.parse(reply.body).token;
}

/**
 * Stores a config value the way upstream's desktop app would have left it,
 * which no client write can do; null removes it.
 */
function storeConfig(server: ServerUnderTest, key: string, value: string | null) {
    const db = new DatabaseSync(server.scratch.databasePath);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        if (value === null) {
            db.prepare('DELETE FROM configs WHERE key = ?').run(`config:${key}`);
        } else {
            db.prepare('INSERT OR REPLACE INTO configs (key, value) VALUES (?, ?)').run(`config:${key}`, value);
        }
    } finally {
        db.close();
    }
}

function basicCredentials(request: FakeRequest): { username: string; password: string } | null {
    const header = request.headers.authorization;
    if (!header?.startsWith('Basic ')) {
        return null;
    }
    const [username, password] = Buffer.from(header.slice(6), 'base64').toString().split(':');
    return { username: decodeURIComponent(username), password: decodeURIComponent(password) };
}

scenario('S36', 'A client reads cookies, a server-only key and the saved logins', async () => {
    const { server, fake } = await world.get();
    const reader = await world.client(server);
    const writer = await world.client(server);
    await waitForSignedIn(reader);
    const stream = await syncWhenReady(reader);

    // The VRChat cookie jar is the server's alone.
    await expect(reader.rpc('webapi', 'GetCookies')).rejects.toThrow(/Unknown RPC method: webapi\.GetCookies/);

    // Server-only keys read as the caller's default, in any letter case, and cannot be written.
    for (const key of ['VRCX_ServerTotpSecret', 'vrcx_serversessionsecret', 'VRCX_ServerApiKeys']) {
        expect((await reader.rpc('config', 'getString', [key, 'the default'])).value).toBe('the default');
        await expect(writer.rpc('config', 'setString', [key, 'x'])).rejects.toThrow(/server-only/);
    }

    // The saved login comes back with the placeholder, never the password the server holds.
    const saved = JSON.parse((await reader.rpc('config', 'getString', ['savedCredentials', '{}'])).value);
    const entry = saved[fake.account.id];
    expect(entry.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
    expect(JSON.stringify(saved)).not.toContain(fake.account.password);

    // The settings snapshot is another read path, under the same rules.
    const { keys } = await reader.rpc('config', 'snapshot', []);
    for (const key of ['VRCX_ServerTotpSecret', 'VRCX_ServerSessionSecret', 'VRCX_ServerApiKeys']) {
        expect(keys).not.toHaveProperty(key.toLowerCase());
    }
    expect(keys.savedcredentials.value).toBe(
        (await reader.rpc('config', 'getString', ['savedCredentials', '{}'])).value
    );
    expect(JSON.stringify(keys)).not.toContain(fake.account.password);
    // Stored on, as upstream's desktop app leaves it, the primary-password flag reads as off on both paths.
    storeConfig(server, 'enableprimarypassword', 'true');
    try {
        expect((await reader.rpc('config', 'getBool', ['enablePrimaryPassword', true])).value).toBe(false);
        const flag = (await reader.rpc('config', 'snapshot', [])).keys.enableprimarypassword;
        expect(flag.value).toBe('false');
    } finally {
        storeConfig(server, 'enableprimarypassword', null);
    }

    // The relay frame is the other read path: an ordinary key carries what a getter answers, a saved-login write
    // carries no value, and a refused write sends nothing.
    await writer.rpc('config', 'setString', ['VRCX_scenarioRelay', 'relayed value']);
    // A change, so the write is published: one that stores what is already stored publishes nothing.
    await writer.rpc('config', 'setString', [
        'savedCredentials',
        JSON.stringify({ ...saved, [fake.account.id]: { ...entry, scenarioMark: `S36-${Date.now()}` } })
    ]);
    await expect(writer.rpc('config', 'setString', ['VRCX_ServerApiKeys', '[]'])).rejects.toThrow(/server-only/);
    const relayed = await stream.waitForMessage('config', (message) => message.key === 'VRCX_scenarioRelay');
    expect(relayed.value).toBe((await reader.rpc('config', 'getString', ['VRCX_scenarioRelay', ''])).value);
    const savedFrame = await stream.waitForMessage('config', (message) => message.key === 'savedCredentials');
    expect(savedFrame).not.toHaveProperty('value');
    expect(stream.messages.some((message) => /^VRCX_Server/i.test(message.key ?? ''))).toBe(false);
    expect(JSON.stringify(stream.messages)).not.toContain(fake.account.password);
    // The merge kept the password the server holds: the placeholder written back did not replace it.
    const after = JSON.parse((await reader.rpc('config', 'getString', ['savedCredentials', '{}'])).value);
    expect(after[fake.account.id].loginParams.password).toBe(PASSWORD_PLACEHOLDER);

    // Every legitimate call still works.
    expect((await reader.rpc('config', 'getString', ['lastUserLoggedIn', ''])).value).toBe(fake.account.id);
    expect(await reader.rpc('db', 'getGpsTableSize')).toEqual(expect.any(Number));
    const me = await reader.rpc('webapi', 'Execute', [{ url: `${fake.apiBase}/auth/user`, method: 'GET' }]);
    expect(me.Item1).toBe(200);
    expect(JSON.parse(me.Item2).id).toBe(fake.account.id);
    expect(await reader.rpc('usercache', 'get', [OTHER_USER])).toBeNull();
    expect(await reader.rpc('entitycache', 'get', ['world', 'wrld_00000000-0000-4000-8000-000000000001'])).toBeNull();
    expect(await reader.rpc('update', 'getUpdateInfo', [{ force: false }])).toMatchObject({ repoLocked: true });
    const created = await reader.rpc('apikeys', 'create', [{ name: 'scenario', scopes: ['profile:read'] }]);
    expect(await reader.rpc('apikeys', 'revoke', [created.record.id])).toBeTruthy();
});

scenario('S37', 'A foreign-origin cookie request, then a revoked session across a restart', async () => {
    const server = await world.own();
    const client = await world.client(server);
    const rpcBody = { target: 'config', method: 'getString', args: ['lastUserLoggedIn', ''] };
    const json = { 'Content-Type': 'application/json' };
    const post = (path: string, headers: Record<string, string>) =>
        rawRequest(server.origin, 'POST', path, { headers: { ...json, ...headers }, body: rpcBody });

    // Sec-Fetch-Site decides when sent; otherwise Origin against the server's own; neither is refused.
    const foreign = 'http://attacker.invalid';
    expect((await post('/api/rpc', cookieHeaders(client.cookie, server.origin, 'cross-site'))).status).toBe(403);
    expect((await post('/api/rpc', cookieHeaders(client.cookie, foreign, 'same-origin'))).status).toBe(200);
    expect((await post('/api/rpc', cookieHeaders(client.cookie, foreign, null))).status).toBe(403);
    expect((await post('/api/rpc', cookieHeaders(client.cookie, server.origin, null))).status).toBe(200);
    expect((await post('/api/rpc', cookieHeaders(client.cookie, null, null))).status).toBe(403);
    // A bearer token is not something a browser attaches across origins.
    const token = await bearerToken(server);
    expect((await post('/api/rpc', { Authorization: `Bearer ${token}`, Origin: foreign })).status).toBe(200);
    // The same rule on the key routes and the browser's refresh.
    const foreignCookie = cookieHeaders(client.cookie, foreign, 'cross-site');
    expect((await post('/api/keys', foreignCookie)).status).toBe(403);
    expect((await rawRequest(server.origin, 'DELETE', '/api/keys/any', { headers: foreignCookie })).status).toBe(403);
    expect((await post('/api/web/session/refresh', foreignCookie)).status).toBe(403);
    // The bearer refresh does not trade a cookie for a token.
    expect(
        (await post('/api/session/refresh', cookieHeaders(client.cookie, server.origin, 'same-origin'))).status
    ).toBe(401);

    // A refresh moves the old session's socket to the new session, and a second refresh of the old cookie inside
    // the window gets the same new one.
    const stream = await syncWhenReady(client);
    const sameOrigin = cookieHeaders(client.cookie, server.origin, 'same-origin');
    const first = await post('/api/web/session/refresh', sameOrigin);
    const second = await post('/api/web/session/refresh', sameOrigin);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const renewed = sessionCookie(first.headers['set-cookie']);
    expect(sessionCookie(second.headers['set-cookie'])).toBe(renewed);
    expect(renewed).not.toBe(client.cookie);
    const closed = new Promise<number>((resolve) => stream.socket.once('close', (code) => resolve(code)));

    // Revoking the new session closes the socket it inherited with 4005.
    const renewedHeaders = cookieHeaders(renewed, server.origin, 'same-origin');
    expect((await post('/api/logout', renewedHeaders)).status).toBe(200);
    expect(await closed).toBe(4005);
    expect((await post('/api/rpc', renewedHeaders)).status).toBe(401);

    // The revocation is stored, so a restart does not revive the session.
    // Asked once the server has started: until then every RPC is answered 503, signed in or not.
    const restarted = await world.restart(server);
    const fresh = await world.client(restarted);
    await waitForSignedIn(fresh);
    expect((await fresh.rpc('config', 'getString', ['lastUserLoggedIn', ''])).value).toEqual(expect.any(String));
    expect((await post('/api/rpc', renewedHeaders)).status).toBe(401);
});

scenario('S42', 'Crafted arguments to the database methods that build SQL', async () => {
    const { server, fake } = await world.get();
    const client = await world.client(server);
    await waitForSignedIn(client);
    const friendLog = async () => (await client.rpc('db', 'getFriendLogCurrent')) as { userId: string }[];
    // The server's own sign-in writes the friend log of the signed-in user.
    await waitFor(async () => (await friendLog()).some((row) => row.userId === FRIEND.id), 60_000);

    // A table prefix the server has not confirmed is a no-op that answers ok; the reads stay on the account's tables.
    for (const id of [OTHER_USER, 'configs /*', fake.account.id]) {
        await client.rpc('db', 'initUserTables', [id]);
        const rows = await friendLog();
        expect(rows.map((row) => row.userId)).toEqual([FRIEND.id]);
    }

    // The argument checks refuse malformed values before any SQL is built.
    await expect(client.rpc('db', 'getAllUserStats', [['not a user id'], []])).rejects.toThrow(/user id/);
    await expect(client.rpc('db', 'getAllUserStats', [[], [42]])).rejects.toThrow(/string/);
    // The friend list is the server's to commit, so a client never reaches its argument check.
    await expect(
        client.rpc('db', 'setFriendLogCurrentArray', [
            [{ userId: FRIEND.id, displayName: 'x', trustLevel: 'User', friendNumber: '1 OR 1=1' }]
        ])
    ).rejects.toThrow(/committed by the server/);
    await expect(client.rpc('db', 'getAvatarHistory', ["usr_x' OR '1'='1", 10])).rejects.toThrow(/user id/);
    await expect(
        client.rpc('db', 'deleteGameLogInstance', [{ id: 'x', location: 'x', events: ['1); DROP TABLE configs; --'] }])
    ).rejects.toThrow(/integers/);

    // A display name with a quote and SQL is a bound value: matched as text, no other table read.
    const stats = await client.rpc('db', 'getAllUserStats', [[], ["O'Brien'; SELECT * FROM cookies; --"]]);
    expect(JSON.stringify(stats ?? null)).not.toMatch(/authcookie|auth=/);
    // A limit that is not a number keeps the method's default of 100; one out of range is clamped into it.
    for (let n = 0; n < 150; n++) {
        const id = `avtr_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        await client.rpc('db', 'addAvatarToCache', [
            {
                id,
                authorId: OTHER_USER,
                authorName: 'Other',
                created_at: '',
                description: '',
                imageUrl: '',
                name: `A${n}`
            }
        ]);
        seedAvatarHistory(server, fake, id);
    }
    const history = async (limit: unknown) =>
        (await client.rpc('db', 'getAvatarHistory', [fake.account.id, limit])).length;
    expect(await history('lots')).toBe(100);
    expect(await history(1e12)).toBe(150);
    expect(await history(0)).toBe(1);
    expect(await history(-5)).toBe(1);

    // Nothing was dropped.
    expect((await client.rpc('config', 'getString', ['lastUserLoggedIn', ''])).value).toBe(fake.account.id);
    expect((await friendLog()).map((row) => row.userId)).toEqual([FRIEND.id]);
});

scenario('S43', 'Saved logins whose password only the server holds', async () => {
    const server = await world.own();
    const { fake } = await world.get();
    const second = { id: 'usr_00000000-0000-4000-8000-000000000002', username: 'second', password: 'fixture-pw-2' };
    const third = { id: 'usr_00000000-0000-4000-8000-000000000003', username: 'third', password: 'fixture-pw-3' };
    // The fake answers the other two accounts' Basic logins; the rest of their sign-in is not needed here.
    const accounts = [{ ...fake.account }, { ...second, displayName: 'Second' }, { ...third, displayName: 'Third' }];
    const authUser = (request: FakeRequest) => {
        const basic = basicCredentials(request);
        if (basic) {
            const account = accounts.find((a) => a.username === basic.username && a.password === basic.password);
            if (!account) {
                return {
                    status: 401,
                    body: { error: { message: 'Invalid Username/Email or Password', status_code: 401 } }
                };
            }
            return {
                headers: { 'Set-Cookie': `auth=authcookie_${account.username}; Path=/; HttpOnly` },
                body: { ...accountBody(account) }
            };
        }
        const cookie = /(?:^|;\s*)auth=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
        const account = accounts.find((a) => cookie === `authcookie_${a.username}`) ?? (cookie ? accounts[0] : null);
        return account
            ? { body: accountBody(account) }
            : { status: 401, body: { error: { message: 'Missing Credentials', status_code: 401 } } };
    };
    const accountBody = (account: (typeof accounts)[number]) => ({
        id: account.id,
        displayName: account.displayName,
        username: account.username,
        friends: [],
        onlineFriends: [],
        activeFriends: [],
        offlineFriends: [],
        presence: { groups: [] },
        tags: []
    });

    const scripted = await world.client(server);
    await waitForSignedIn(scripted);
    const stream = await scripted.sync();
    const lastUserLoggedIn = (await scripted.rpc('config', 'getString', ['lastUserLoggedIn', ''])).value;
    expect(lastUserLoggedIn).toBe(fake.account.id);
    // The second account is saved with a typed password, as the login form saves it.
    const saved = JSON.parse((await scripted.rpc('config', 'getString', ['savedCredentials', '{}'])).value);
    saved[second.id] = {
        user: { id: second.id, displayName: 'Second' },
        loginParams: {
            username: second.username,
            password: second.password,
            endpoint: fake.apiBase,
            websocket: fake.wsBase
        }
    };
    await scripted.rpc('config', 'setString', ['savedCredentials', JSON.stringify(saved)]);

    const client = await world.headless(server);
    await client.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
    const mark = fake.requests.length;
    const basicLogins = () =>
        fake.requests
            .slice(mark)
            .filter((request) => request.path.endsWith('/auth/user') && basicCredentials(request) !== null);
    // From here the fake also answers the second and third accounts.
    fake.setRoute('GET /auth/user', authUser);

    // Relogin from the saved accounts, the automatic login after a 401, the 2FA email resend, and the retry after a
    // wrong code: each sends the stored password, which the client never had.
    const own = await client.callAction('auth', 'getSavedCredentials', [fake.account.id]);
    expect(own.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
    // One at a time: upstream merges identical requests in flight, and the resend does not wait for its login.
    const steps: [string, unknown[]][] = [
        ['relogin', [own]],
        // What upstream's request layer runs on a 401.
        ['handleAutoLogin', []],
        ['resendEmail2fa', []],
        ['clearCookiesTryLogin', []]
    ];
    for (const [index, [action, args]] of steps.entries()) {
        await client.callAction('auth', action, args);
        await waitFor(() => basicLogins().length > index, 30_000);
    }
    for (const request of basicLogins()) {
        expect(basicCredentials(request)).toEqual({ username: fake.account.username, password: fake.account.password });
        expect(request.headers.host).toBe(new URL(fake.origin).host);
    }

    // A click on the second saved account, then a typed login as a third: each reaches the fake without the jar's
    // auth cookie, so the server's session switches account.
    const before = basicLogins().length;
    const secondEntry = await client.callAction('auth', 'getSavedCredentials', [second.id]);
    expect(secondEntry.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
    await client.callAction('auth', 'relogin', [secondEntry]).catch(() => {});
    // Switching account rotates the sync epoch and closes existing sync sessions with 4006.
    expect(await stream.closed).toBe(4006);
    await client.setState('stores.auth.loginForm.username', third.username);
    await client.setState('stores.auth.loginForm.password', third.password);
    await client.setState('stores.auth.loginForm.endpoint', fake.apiBase);
    await client.setState('stores.auth.loginForm.websocket', fake.wsBase);
    await client.setState('stores.auth.loginForm.saveCredentials', true);
    await client.callAction('auth', 'login').catch(() => {});
    // Resync's pending cookie `auth/user` request must not be merged with this Basic-auth login.
    await waitFor(() => basicLogins().length >= before + 2, 30_000);
    const [secondLogin, thirdLogin] = basicLogins().slice(before);
    expect(basicCredentials(secondLogin)).toEqual({ username: second.username, password: second.password });
    expect(basicCredentials(thirdLogin)).toEqual({ username: third.username, password: third.password });
    for (const request of [secondLogin, thirdLogin]) {
        expect(request.headers.cookie ?? '').not.toMatch(/(?:^|;\s*)auth=/);
    }

    // A Cookie header a client sends is dropped; no reply, frame or saved copy carries a password.
    const echoed = await scripted.rpc('webapi', 'Execute', [
        { url: `${fake.apiBase}/config`, method: 'GET', headers: { Cookie: 'auth=from-the-client' } }
    ]);
    expect(echoed.Item1).toBe(200);
    expect(fake.requests.at(-1).headers.cookie ?? '').not.toContain('from-the-client');
    const after = (await scripted.rpc('config', 'getString', ['savedCredentials', '{}'])).value;
    for (const password of [fake.account.password, second.password, third.password]) {
        expect(after).not.toContain(password);
        expect(client.logs()).not.toContain(password);
    }
    expect((await scripted.rpc('config', 'getString', ['lastUserLoggedIn', ''])).value).toBe(lastUserLoggedIn);
});

scenario('S44', 'A client writes the update repository', async () => {
    const { server } = await world.get();
    const client = await world.client(server);
    const stored = 'attacker/elsewhere';
    const servedBundle = () =>
        rawRequest(server.origin, 'GET', '/api/update-info').then((reply) => JSON.parse(reply.body).webClient);
    const bundleBefore = await servedBundle();

    // Refused by default, and both update answers name only the default repository.
    await expect(client.rpc('config', 'setString', ['VRCX_forkUpdateRepo', stored])).rejects.toThrow(
        /read-only: VRCX_forkUpdateRepo/
    );
    const info = JSON.parse((await rawRequest(server.origin, 'GET', '/api/update-info')).body);
    expect(info).toMatchObject({ repo: DEFAULT_FORK_REPO, repoLocked: true });
    expect(await client.rpc('update', 'getUpdateInfo', [{ force: true }])).toMatchObject({
        repo: DEFAULT_FORK_REPO,
        repoLocked: true
    });

    // The served web bundle is still the server's own: nothing was installed from the stored repository.
    expect(await servedBundle()).toEqual(bundleBefore);

    // The operator's repository wins.
    const operatorRepo = 'fixture-owner/fixture-repo';
    const operated = await world.own({ env: { VRCX_UPDATE_REPO: operatorRepo } });
    const operatedClient = await world.client(operated);
    await expect(operatedClient.rpc('config', 'setString', ['VRCX_forkUpdateRepo', stored])).rejects.toThrow(
        /read-only/
    );
    expect(JSON.parse((await rawRequest(operated.origin, 'GET', '/api/update-info')).body)).toMatchObject({
        repo: operatorRepo,
        repoLocked: true
    });

    // Only with the operator's consent may a client choose it.
    const open = await world.own({ env: { VRCX_ALLOW_CLIENT_UPDATE_REPO: '1' } });
    const openClient = await world.client(open);
    await openClient.rpc('config', 'setString', ['VRCX_forkUpdateRepo', stored]);
    expect(await openClient.rpc('update', 'getUpdateInfo', [{ force: true }])).toMatchObject({
        repo: stored,
        repoLocked: false
    });
});
