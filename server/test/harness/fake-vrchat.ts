/**
 * A scripted stand-in for VRChat's REST API and pipeline, on loopback and a
 * free port. A real server rather than request interceptors, so the server
 * under test runs its own HTTP, cookie and WebSocket code against it.
 *
 * Routes are keyed by method and path (`GET /api/1/auth/user`). An unknown
 * route answers 404 with VRChat's error shape and is kept in `unhandled`, so
 * a test can show which request upstream made that the fake does not know.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket } from 'ws';

export type FakeRequest = {
    method: string;
    path: string;
    query: Record<string, string>;
    headers: http.IncomingHttpHeaders;
    body: string;
};

export type FakeReply = {
    status?: number;
    headers?: Record<string, string | string[]>;
    body?: unknown;
};

export type FakeRoute = FakeReply | ((req: FakeRequest) => FakeReply | Promise<FakeReply>);

export type FakeAccount = {
    id: string;
    displayName: string;
    username: string;
    password: string;
};

/** A friend of the fake's account, as VRChat's `LimitedUser` with the fields upstream reads. */
export type FakeFriend = {
    id: string;
    displayName: string;
    /** `online`, `active` or `offline`. */
    state: string;
    location: string;
    status: string;
    statusDescription: string;
    bio: string;
    [field: string]: unknown;
};

/** A friend with fixture values: `n` picks a stable id and name. */
export function fakeFriend(n: number, fields: Partial<FakeFriend> = {}): FakeFriend {
    const suffix = String(n).padStart(12, '0');
    return {
        id: `usr_00000000-0000-4000-9000-${suffix}`,
        displayName: `Fixture Friend ${n}`,
        state: 'online',
        location: 'private',
        status: 'active',
        statusDescription: '',
        bio: '',
        bioLinks: [],
        tags: [],
        developerType: 'none',
        isFriend: true,
        last_platform: 'standalonewindows',
        platform: 'standalonewindows',
        currentAvatarImageUrl: '',
        currentAvatarThumbnailImageUrl: '',
        profilePicOverride: '',
        userIcon: '',
        friendKey: `fixture-key-${n}`,
        last_login: new Date(0).toISOString(),
        ...fields
    };
}

export type FakeVRChatScript = {
    account?: Partial<FakeAccount>;
    /** The account's friends at start; `addFriend` and `updateFriend` change the list later. */
    friends?: FakeFriend[];
    /** Extra or replacement routes, keyed `METHOD /path`. */
    routes?: Record<string, FakeRoute>;
};

export type FakeVRChat = {
    origin: string;
    /** What the server's `--endpoint` takes. */
    apiBase: string;
    /** What the server's `--websocket` takes. */
    wsBase: string;
    account: FakeAccount;
    /** Every request received, in order. */
    requests: FakeRequest[];
    /** Requests no route answered. */
    unhandled: FakeRequest[];
    /**
     * Requests for any other host, refused. The launcher makes the fake the
     * server's proxy, so a request upstream makes off loopback lands here
     * instead of leaving the machine.
     */
    offLoopback: string[];
    /** Pipeline sockets currently open. */
    sockets: () => number;
    setRoute: (key: string, route: FakeRoute) => void;
    /** The route the fake answers `key` with now, so a test can put it back. */
    route: (key: string) => FakeRoute | undefined;
    /** The account's friends as the fake answers them now. */
    friends: FakeFriend[];
    /** Adds a friend to the lists the fake answers; send the `friend-add` frame separately. */
    addFriend: (friend: FakeFriend) => void;
    /** Changes a friend's fields in every later answer. */
    updateFriend: (id: string, fields: Partial<FakeFriend>) => FakeFriend;
    /** Sends a pipeline frame to every open socket, VRChat's `content` as a JSON string. */
    pushFrame: (frame: { type: string; content?: unknown } | string) => number;
    /** Cuts every open pipeline socket without a close frame, as a dropped connection does. */
    dropSockets: () => number;
    /** Resolves once a pipeline socket is open. */
    waitForSocket: (timeoutMs?: number) => Promise<void>;
    close: () => Promise<void>;
};

const API_PREFIX = '/api/1';
const AUTH_COOKIE = 'authcookie_harness_0000000000000000';
const PIPELINE_TOKEN = 'pipeline_token_harness';

export const DEFAULT_ACCOUNT: FakeAccount = {
    id: 'usr_00000000-0000-4000-8000-000000000001',
    displayName: 'Harness User',
    username: 'harness',
    password: 'harness-password'
};

function vrchatError(status: number, message: string): FakeReply {
    return { status, body: { error: { message, status_code: status } } };
}

function readCookie(header: string | undefined, name: string): string | undefined {
    for (const part of header?.split(';') ?? []) {
        const [key, ...rest] = part.trim().split('=');
        if (key === name) {
            return rest.join('=');
        }
    }
    return undefined;
}

/** The current-user object upstream reads at login; only the fields a fresh account has, and its friends' ids. */
export function currentUserBody(account: FakeAccount, friends: FakeFriend[] = []) {
    const ids = (state: string) => friends.filter((friend) => friend.state === state).map((friend) => friend.id);
    return {
        id: account.id,
        displayName: account.displayName,
        username: account.username,
        bio: '',
        bioLinks: [],
        currentAvatar: '',
        currentAvatarImageUrl: '',
        currentAvatarThumbnailImageUrl: '',
        currentAvatarTags: [],
        date_joined: '2020-01-01',
        developerType: 'none',
        friendKey: '',
        friends: friends.map((friend) => friend.id),
        onlineFriends: ids('online'),
        activeFriends: ids('active'),
        offlineFriends: ids('offline'),
        hasLoggedInFromClient: true,
        homeLocation: '',
        isFriend: false,
        last_login: new Date(0).toISOString(),
        last_activity: new Date(0).toISOString(),
        last_platform: 'standalonewindows',
        pastDisplayNames: [],
        presence: {
            avatarThumbnail: '',
            displayName: account.displayName,
            groups: [],
            id: account.id,
            instance: 'offline',
            instanceType: '',
            platform: '',
            status: 'active',
            travelingToInstance: '',
            travelingToWorld: '',
            world: 'offline'
        },
        profilePicOverride: '',
        state: 'online',
        status: 'active',
        statusDescription: '',
        statusHistory: [],
        tags: [],
        twoFactorAuthEnabled: false,
        userIcon: '',
        allowAvatarCopying: false
    };
}

/**
 * The routes a login and a `serve` boot need, for a fresh account with no
 * friends, favourites, notifications or groups. Found by booting `serve`
 * against the fake and adding each request it logged as unhandled.
 */
function defaultRoutes(account: FakeAccount, friends: FakeFriend[]): Record<string, FakeRoute> {
    const isAuthed = (req: FakeRequest) => readCookie(req.headers.cookie, 'auth') === AUTH_COOKIE;
    const empty: FakeReply = { body: [] };
    return {
        'GET /config': {
            body: {
                clientApiKey: 'harness',
                sdkUnityVersion: '2022.3.22f1',
                serverName: 'harness',
                announcements: [],
                dynamicWorldRows: [],
                whiteListedAssetUrls: []
            }
        },
        'GET /auth/user': (req) => {
            const basic = req.headers.authorization;
            if (basic?.startsWith('Basic ')) {
                const [user, password] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
                if (
                    decodeURIComponent(user) !== account.username ||
                    decodeURIComponent(password) !== account.password
                ) {
                    return vrchatError(401, 'Invalid Username/Email or Password');
                }
                return {
                    headers: { 'Set-Cookie': `auth=${AUTH_COOKIE}; Path=/; HttpOnly` },
                    body: currentUserBody(account, friends)
                };
            }
            return isAuthed(req)
                ? { body: currentUserBody(account, friends) }
                : vrchatError(401, 'Missing Credentials');
        },
        'GET /auth': (req) =>
            isAuthed(req) ? { body: { ok: true, token: PIPELINE_TOKEN } } : vrchatError(401, 'Missing Credentials'),
        'GET /auth/permissions': empty,
        'GET /auth/user/friends': (req) => {
            const offline = req.query.offline === 'true';
            const offset = Number(req.query.offset ?? 0);
            const n = Number(req.query.n ?? 50);
            const listed = friends.filter((friend) => (friend.state === 'offline') === offline);
            return { body: listed.slice(offset, offset + n) };
        },
        'GET /auth/user/notifications': empty,
        'GET /auth/user/playermoderations': empty,
        'GET /auth/user/avatarmoderations': empty,
        'GET /auth/user/favoritelimits': { body: {} },
        'GET /favorites': empty,
        'GET /favorite/groups': empty,
        'GET /worlds': empty,
        'GET /avatars': empty,
        'GET /instanceOptions': { body: { categories: [], vibes: [] } },
        'GET /cosmetics/index/profileEffect': empty,
        'GET /cosmetics/index/iconFrame': empty,
        'GET /cosmetics/index/nameplateEffect': empty,
        'GET /economy/purchases': empty,
        'GET /economy/store/shelves': empty,
        'GET /inventory': { body: { data: [], totalCount: 0 } },
        [`GET /users/${account.id}/groups`]: empty,
        [`GET /users/${account.id}/clientConfig`]: { body: {} },
        [`GET /users/${account.id}/groups/permissions`]: { body: {} },
        [`GET /users/${account.id}/instances/groups`]: { body: { instances: [] } },
        'GET /notifications': empty,
        'GET /userNotes': empty,
        'PUT /logout': { body: { success: { message: 'Ok!', status_code: 200 } } }
    };
}

/** `METHOD /path` as routes are stored: method upper-cased, `/api/1` dropped, as lookups drop it. */
function routeKey(key: string): string {
    const [method, ...rest] = key.split(' ');
    const routePath = rest.join(' ');
    return `${method.toUpperCase()} ${routePath.startsWith(API_PREFIX) ? routePath.slice(API_PREFIX.length) : routePath}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the fake on `127.0.0.1` and a free port.
 *
 * @param [script] The account and any routes to add or replace
 */
export async function startFakeVRChat(script: FakeVRChatScript = {}): Promise<FakeVRChat> {
    const account: FakeAccount = { ...DEFAULT_ACCOUNT, ...script.account };
    const friends: FakeFriend[] = [...(script.friends ?? [])];
    const routes = new Map<string, FakeRoute>(Object.entries(defaultRoutes(account, friends)));
    const userRoute = (id: string) => () => {
        const friend = friends.find((entry) => entry.id === id);
        return friend ? { body: friend } : vrchatError(404, 'User not found');
    };
    const friendStatus: FakeReply = { body: { isFriend: true, incomingRequest: false, outgoingRequest: false } };
    for (const friend of friends) {
        routes.set(`GET /users/${friend.id}`, userRoute(friend.id));
        // The public profile, where upstream reads the bio it compares with the stored one.
        routes.set(`GET /profile/${friend.id}`, userRoute(friend.id));
        routes.set(`GET /user/${friend.id}/friendStatus`, friendStatus);
    }
    for (const [key, route] of Object.entries(script.routes ?? {})) {
        routes.set(routeKey(key), route);
    }
    const requests: FakeRequest[] = [];
    const unhandled: FakeRequest[] = [];
    const offLoopback: string[] = [];

    const respond = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        // A proxied plain-HTTP request names its absolute URL.
        if (req.url && !req.url.startsWith('/')) {
            offLoopback.push(`${req.method} ${req.url}`);
            res.writeHead(502).end();
            return;
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const record: FakeRequest = {
            method: req.method ?? 'GET',
            path: url.pathname,
            query: Object.fromEntries(url.searchParams),
            headers: req.headers,
            body: await readBody(req)
        };
        requests.push(record);
        const routePath = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
        const route = routes.get(`${record.method} ${routePath}`);
        let reply: FakeReply;
        if (!route) {
            unhandled.push(record);
            reply = vrchatError(404, `Not found in the fake: ${record.method} ${url.pathname}`);
        } else {
            try {
                reply = typeof route === 'function' ? await route(record) : route;
            } catch (err) {
                reply = vrchatError(500, err instanceof Error ? err.message : String(err));
            }
        }
        const body = reply.body === undefined ? '' : JSON.stringify(reply.body);
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
        res.end(body);
    };
    const server = http.createServer((req, res) => {
        respond(req, res).catch((err) => {
            if (!res.headersSent) {
                res.writeHead(500);
            }
            res.end(err instanceof Error ? err.message : String(err));
        });
    });

    // A proxied HTTPS request or WebSocket asks to tunnel to its host.
    server.on('connect', (req, socket) => {
        offLoopback.push(`CONNECT ${req.url}`);
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });

    const wss = new WebSocketServer({ server });
    const sockets = new Set<WebSocket>();
    const socketWaiters: (() => void)[] = [];
    wss.on('connection', (ws, req) => {
        requests.push({
            method: 'UPGRADE',
            path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
            query: Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams),
            headers: req.headers,
            body: ''
        });
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));
        for (const wake of socketWaiters.splice(0)) {
            wake();
        }
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;

    return {
        origin,
        apiBase: `${origin}${API_PREFIX}`,
        wsBase: `ws://127.0.0.1:${port}`,
        account,
        requests,
        unhandled,
        offLoopback,
        sockets: () => sockets.size,
        setRoute(key, route) {
            routes.set(routeKey(key), route);
        },
        route(key) {
            return routes.get(routeKey(key));
        },
        friends,
        addFriend(friend) {
            friends.push(friend);
            routes.set(`GET /users/${friend.id}`, userRoute(friend.id));
            routes.set(`GET /profile/${friend.id}`, userRoute(friend.id));
            routes.set(`GET /user/${friend.id}/friendStatus`, friendStatus);
        },
        updateFriend(id, fields) {
            const friend = friends.find((entry) => entry.id === id);
            if (!friend) {
                throw new Error(`No friend ${id} in the fake`);
            }
            Object.assign(friend, fields);
            return friend;
        },
        pushFrame(frame) {
            const data =
                typeof frame === 'string'
                    ? frame
                    : JSON.stringify({
                          type: frame.type,
                          content:
                              typeof frame.content === 'string' ? frame.content : JSON.stringify(frame.content ?? {})
                      });
            for (const ws of sockets) {
                ws.send(data);
            }
            return sockets.size;
        },
        dropSockets() {
            const count = sockets.size;
            for (const ws of sockets) {
                ws.terminate();
            }
            return count;
        },
        waitForSocket(timeoutMs = 30_000) {
            if (sockets.size > 0) {
                return Promise.resolve();
            }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('No pipeline socket opened in time')), timeoutMs);
                socketWaiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        },
        async close() {
            for (const ws of sockets) {
                ws.terminate();
            }
            await new Promise<void>((resolve) => wss.close(() => resolve()));
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    };
}
