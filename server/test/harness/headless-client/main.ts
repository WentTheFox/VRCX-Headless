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
import { encodeRpcValue } from '../../../../shared/protocol/codec.ts';
import { installFakeDesktopPreload } from './fake-preload.ts';
import { records } from './recorder.ts';
import { asText } from '../../../../shared/protocol/text.ts';

export type ClientRequest = {
    id: number;
    op:
        | 'getState'
        | 'setState'
        | 'getRecords'
        | 'callAction'
        | 'callFunction'
        | 'rpcCalls'
        | 'holdRpc'
        | 'heldRpc'
        | 'releaseRpc'
        | 'dropRpcReply'
        | 'advanceClock'
        | 'syncControl';
    args: unknown[];
};

/** What a test does to the web client's sync connection: drop it, and refuse or allow new ones. */
export type SyncCommand = 'drop' | 'block' | 'unblock';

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

/** An RPC the page sent: its target, method, arguments and request id, if it carried one. */
export type PageRpcCall = { target: string; method: string; args: unknown[]; requestId: string | null };

const rpcCalls: PageRpcCall[] = [];
/** RPC methods whose replies are held once they arrive, until released. */
const holds = new Map<string, { held: number; release: () => void; gate: Promise<void> }>();
/** RPC methods whose next reply is lost: the server answers, the page sees a failed fetch. */
const drops = new Set<string>();

function readRpcCall(body: string, requestId: string | null): PageRpcCall {
    try {
        const { target, method, args } = JSON.parse(body);
        return { target, method, args: args ?? [], requestId };
    } catch {
        return { target: '', method: '', args: [], requestId };
    }
}

let clockOffset = 0;
/** Moves the page's clock on: `Date.now()` and `new Date()` with no argument read ahead by `ms` from then on. */
function advanceClock(ms: number) {
    if (clockOffset === 0) {
        const RealDate = Date;
        class ShiftedDate extends RealDate {
            constructor(...args: any[]) {
                if (args.length === 0) {
                    super(RealDate.now() + clockOffset);
                } else {
                    super(...(args as [any]));
                }
            }
            static now() {
                return RealDate.now() + clockOffset;
            }
        }
        globalThis.Date = ShiftedDate as DateConstructor;
    }
    clockOffset += ms;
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
    globalThis.window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const request = new Request(typeof input === 'string' ? new URL(input, page) : input, init);
        const url = new URL(request.url);
        if (!isSameOrigin(url)) {
            return nativeFetch(request);
        }
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(pageHeaders(request.method.toUpperCase(), false))) {
            headers.set(name, value);
        }
        const outgoing = new Request(request, { headers });
        if (url.pathname !== '/api/rpc') {
            return nativeFetch(outgoing);
        }
        const call = readRpcCall(await outgoing.clone().text(), headers.get('X-Vrcx-Request'));
        rpcCalls.push(call);
        const response = await nativeFetch(outgoing);
        // Held first, so a test can stop the server before a reply it drops is reported lost.
        const hold = holds.get(call.method);
        if (hold) {
            hold.held++;
            await hold.gate;
        }
        if (drops.delete(call.method)) {
            await response.arrayBuffer().catch(() => {});
            throw new TypeError('fetch failed: the reply was lost');
        }
        return response;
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

const mainProcessWebSocket = globalThis.WebSocket;
const mainProcessFetch = installPage();

/** The web client's sync connection, as a test sees it: how often it was greeted and resynced, and its link. */
const sync = {
    link: null as any,
    hellos: 0,
    refusedResumes: 0,
    /** Resyncs finished: each clears the resync flag once, after its retries. */
    resyncs: 0,
    blocked: false,
    current: null as WebSocket | null
};

/** The page's `WebSocket`, with each sync socket counted and a test able to drop it or refuse the next. */
function syncSockets(PageSocket: typeof WebSocket): typeof WebSocket {
    return class SyncSocket extends PageSocket {
        constructor(input: string | URL, protocols?: string | string[]) {
            const url = new URL(input, origin);
            const isSync = url.pathname === '/api/sync';
            if (isSync && sync.blocked) {
                // A path the server does not upgrade, so the attempt fails as an unreachable server's would.
                url.pathname = '/api/sync-blocked';
            }
            super(url, protocols);
            if (!isSync) {
                return;
            }
            sync.current = this;
            this.addEventListener('message', (event) => {
                const message = JSON.parse(String(event.data));
                if (message.t === 'hello') {
                    sync.hellos += 1;
                    if (sync.hellos > 1 && !message.resumed) {
                        sync.refusedResumes += 1;
                    }
                }
            });
        }
    };
}

function syncControl(command: SyncCommand) {
    if (command === 'drop') {
        sync.current?.close();
    } else {
        sync.blocked = command === 'block';
    }
}

if (desktop) {
    installFakeDesktopPreload(origin, session, mainProcessFetch, mainProcessWebSocket);
    const { installDesktopGlobals } = await import('../../../../client-desktop/shims/install-globals.ts');
    installDesktopGlobals();
    // The desktop's link, for its state and position; it counts no hellos or resyncs.
    const { installedRpcLink } = await import('../../../../client-desktop/shims/agent-rpc.ts');
    sync.link = installedRpcLink();
} else {
    const { installWebGlobals } = await import('../../../../client-web/shims/install-globals.ts');
    installWebGlobals();
    const { installLink } = await import('../../../../client-web/shims/install-link.ts');
    const link = installLink({
        WebSocketImpl: syncSockets(globalThis.window.WebSocket),
        validate: true,
        wrapActions: (actions) => ({
            ...actions,
            setResyncing: (resyncing) => {
                if (!resyncing) {
                    sync.resyncs += 1;
                }
                actions.setResyncing(resyncing);
            }
        })
    });
    sync.link = link;
    void link.start();
}

const { mountHeadlessApp } = await import('../../../src/app.ts');
const { watchState } = await import('../../../../vrcx-patched/src/services/watchState.js');
const { wsState } = await import('../../../../vrcx-patched/src/services/websocket.js');
const { stores } = await mountHeadlessApp();

// Coordinators are modules, not stores: the game log's is how the desktop hands LogWatcher's lines to the stores.
const gameLogCoordinator = await import('../../../../vrcx-patched/src/coordinators/gameLogCoordinator.js');
// The user coordinator's, where opening a user's profile starts.
const userCoordinator = await import('../../../../vrcx-patched/src/coordinators/userCoordinator.js');
// The client's settings repository and database, as the stores call them: a write returns the RPC's promise.
const { default: configRepository } = await import('../../../../vrcx-patched/src/services/config.js');
const { database } = await import('../../../../vrcx-patched/src/services/database/index.js');
// The desktop's settings-backup gate, as its update loop calls it.
const backupGate = desktop ? await import('../../../../client-desktop/device/backup-gate.ts') : null;
const gameRunning = backupGate?.createGameRunningRecorder();

const roots: Record<string, unknown> = {
    stores,
    device: backupGate && {
        noteGameRunning: (isGameRunning: boolean) => gameRunning.note(isGameRunning),
        maybeAutoBackup: () => backupGate.maybeAutoBackup(stores.vrcx)
    },
    configRepository,
    database,
    watchState,
    wsState,
    coordinators: { gameLog: gameLogCoordinator, user: userCoordinator },
    sync
};

function readPath(path: string): unknown {
    let value: unknown = roots;
    for (const part of path.split('.')) {
        value = value === null || value === undefined ? undefined : (value as Record<string, unknown>)[part];
    }
    return value;
}

async function answer({ op, args }: ClientRequest): Promise<unknown> {
    if (op === 'getState') {
        return readPath(asText(args[0]));
    }
    if (op === 'syncControl') {
        syncControl(args[0] as SyncCommand);
        return null;
    }
    if (op === 'setState') {
        // As a form field the user types into: the last part is assigned on the object the rest names.
        const path = asText(args[0]);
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
        // Called on the object that holds it, as `a.b.c()` would be.
        const cut = path.lastIndexOf('.');
        return fn.apply(cut < 0 ? undefined : readPath(path.slice(0, cut)), functionArgs);
    }
    if (op === 'rpcCalls') {
        return rpcCalls;
    }
    if (op === 'holdRpc') {
        const method = asText(args[0]);
        let release: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        holds.set(method, { held: 0, release, gate });
        return undefined;
    }
    if (op === 'heldRpc') {
        return holds.get(asText(args[0]))?.held ?? 0;
    }
    if (op === 'releaseRpc') {
        const method = asText(args[0]);
        holds.get(method)?.release();
        holds.delete(method);
        return undefined;
    }
    if (op === 'dropRpcReply') {
        drops.add(asText(args[0]));
        return undefined;
    }
    if (op === 'advanceClock') {
        advanceClock(Number(args[0]));
        return undefined;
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
