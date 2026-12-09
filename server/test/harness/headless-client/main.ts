/**
 * The headless client: upstream's store graph with the client shims, run in
 * Node against a server under test, as the server runs its own (AGENTS.md
 * §3). Started by `startHeadlessClient` (`index.ts`) with `register.mts`
 * preloaded; it answers the parent over IPC.
 *
 * The page it pretends to be is the server's own: `location` is the server's
 * origin, and the `fetch` and `WebSocket` wrappers send what a browser sends
 * from that page on a same-origin request: the session cookie,
 * `Sec-Fetch-Site: same-origin`, and `Origin` (on every request that is not a
 * `GET` or `HEAD`, and on every upgrade). The server refuses a cookie request
 * with neither. A caller cannot override them; a test of a foreign-origin
 * request builds it itself.
 */
import { encodeRpcValue } from '../../../src/rpc-codec.ts';
import { installFakeDesktopPreload } from './fake-preload.ts';
import { records } from './recorder.ts';

export type ClientRequest = {
    id: number;
    op: 'getState' | 'setState' | 'getRecords' | 'callAction' | 'callFunction';
    args: unknown[];
};

const origin = process.env.VRCX_HEADLESS_SERVER_ORIGIN;
const session = process.env.VRCX_HEADLESS_SESSION;
const desktop = process.env.VRCX_HEADLESS_CLIENT === 'desktop';
if (!origin || !session) {
    throw new Error('VRCX_HEADLESS_SERVER_ORIGIN and VRCX_HEADLESS_SESSION are required');
}

/** The browser's headers for a same-origin request; they win over the caller's, as in a browser. */
function pageHeaders(method: string, upgrade: boolean): Record<string, string> {
    const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin' };
    if (upgrade || (method !== 'GET' && method !== 'HEAD')) {
        headers.Origin = origin;
    }
    // The web page holds the session cookie; the desktop renderer has none (its main process holds a token).
    if (!desktop) {
        headers.Cookie = session;
    }
    return headers;
}

function isSameOrigin(url: URL): boolean {
    return url.origin === origin || url.origin === origin.replace(/^http/, 'ws');
}

function installPage() {
    const page = new URL('/', origin);
    (globalThis.window as any).location = {
        href: page.href,
        origin: page.origin,
        protocol: page.protocol,
        host: page.host,
        hostname: page.hostname,
        port: page.port,
        pathname: page.pathname,
        search: '',
        hash: '',
        assign() {},
        replace() {},
        reload() {}
    };

    const nativeFetch = globalThis.fetch;
    globalThis.window.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
        const request = new Request(typeof input === 'string' ? new URL(input, page) : input, init);
        const url = new URL(request.url);
        if (!isSameOrigin(url)) {
            return nativeFetch(request);
        }
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(pageHeaders(request.method.toUpperCase(), false))) {
            headers.set(name, value);
        }
        return nativeFetch(new Request(request, { headers }));
    };

    const NativeWebSocket = globalThis.WebSocket;
    class PageWebSocket extends NativeWebSocket {
        constructor(input: string | URL, protocols?: string | string[]) {
            const url = new URL(input, page);
            super(url, isSameOrigin(url) ? ({ protocols, headers: pageHeaders('GET', true) } as any) : protocols);
        }
    }
    globalThis.window.WebSocket = PageWebSocket;
    return nativeFetch;
}

const mainProcessFetch = installPage();

if (desktop) {
    installFakeDesktopPreload(origin, session, mainProcessFetch);
    const { installDesktopGlobals } = await import('../../../../client-desktop/shims/install-globals.ts');
    installDesktopGlobals();
} else {
    const { installWebGlobals } = await import('../../../../client-web/shims/install-globals.ts');
    installWebGlobals();
    const { AppDebug } = await import('../../../../vrcx/src/services/appConfig.js');
    AppDebug.websocketDomain = `${origin.replace(/^http/, 'ws')}/api/stream`;
}

const { mountHeadlessApp } = await import('../../../src/app.ts');
const { watchState } = await import('../../../../vrcx/src/services/watchState.js');
const { wsState } = await import('../../../../vrcx/src/services/websocket.js');
const { stores } = await mountHeadlessApp();

// Coordinators are modules, not stores: the game log's is how the desktop hands LogWatcher's lines to the stores.
const gameLogCoordinator = await import('../../../../vrcx/src/coordinators/gameLogCoordinator.js');
const roots: Record<string, unknown> = { stores, watchState, wsState, coordinators: { gameLog: gameLogCoordinator } };

function readPath(path: string): unknown {
    let value: unknown = roots;
    for (const part of path.split('.')) {
        value = value === null || value === undefined ? undefined : (value as Record<string, unknown>)[part];
    }
    return value;
}

async function answer({ op, args }: ClientRequest): Promise<unknown> {
    if (op === 'getState') {
        return readPath(String(args[0]));
    }
    if (op === 'setState') {
        // As a form field the user types into: the last part is assigned on the object the rest names.
        const path = String(args[0]);
        const cut = path.lastIndexOf('.');
        const target = readPath(path.slice(0, cut)) as Record<string, unknown> | null;
        if (cut < 0 || target === null || typeof target !== 'object') {
            throw new Error(`Cannot set ${path}`);
        }
        target[path.slice(cut + 1)] = args[1];
        return undefined;
    }
    if (op === 'callFunction') {
        const [path, functionArgs = []] = args as [string, unknown[]];
        const fn = readPath(path);
        if (typeof fn !== 'function') {
            throw new Error(`${path} is not a function`);
        }
        return fn(...functionArgs);
    }
    if (op === 'getRecords') {
        return records;
    }
    if (op === 'callAction') {
        const [store, action, actionArgs = []] = args as [string, string, unknown[]];
        return stores[store][action](...actionArgs);
    }
    throw new Error(`Unknown request ${String(op)}`);
}

async function reply(message: ClientRequest) {
    try {
        const result = encodeRpcValue(await answer(message));
        process.send({ id: message.id, ok: true, result });
    } catch (err) {
        process.send({ id: message.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
}

process.on('message', (message: ClientRequest) => void reply(message));

process.send({ ready: true });
void stores.auth.autoLoginAfterMounted();
