// @vitest-environment jsdom
/**
 * The web client's link install (`client-web/shims/install-link.ts`):
 * upstream is pointed at the stand-in, not a socket of its own, and every RPC
 * goes through the link.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STAND_IN_SENTINEL } from '../../../shared/link/stand-in.ts';
import { CLOSE_CODES, PROTOCOL } from '../../../shared/protocol/version.ts';
import { AppDebug } from '../../../vrcx-patched/src/services/appConfig.js';
import { watchState } from '../../../vrcx-patched/src/services/watchState.js';
import { setResyncing } from '../../../vrcx-patched/src/shared/utils/resyncState.js';

const wsState = vi.hoisted(() => ({ connected: false }));
vi.mock('../../../vrcx-patched/src/services/websocket.js', () => ({ wsState }));

class FakeSocket extends EventTarget {
    static opened: string[] = [];
    static last: FakeSocket | null = null;
    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
        FakeSocket.opened.push(url);
        FakeSocket.last = this;
    }

    close() {}
}

afterEach(() => {
    FakeSocket.opened = [];
    vi.unstubAllGlobals();
    watchState.isLoggedIn = false;
    watchState.isFriendsLoaded = false;
    setResyncing(false);
});

describe('installLink', () => {
    it('points upstream at the stand-in, and gives it the stand-in socket', async () => {
        const { installLink } = await import('../../../client-web/shims/install-link.ts');
        const before = globalThis.WebSocket;
        installLink({ WebSocketImpl: FakeSocket as any });
        expect(AppDebug.websocketDomain).toBe(STAND_IN_SENTINEL);
        // A sign-in sets the address from its login parameters; the stand-in keeps it.
        AppDebug.websocketDomain = 'wss://pipeline.example.test';
        expect(AppDebug.websocketDomain).toBe(STAND_IN_SENTINEL);
        expect(globalThis.WebSocket).not.toBe(before);
        const pipeline: any = new globalThis.WebSocket(`${AppDebug.websocketDomain}/?auth=headless`);
        expect(pipeline).not.toBeInstanceOf(FakeSocket);
        // Other addresses still get a real socket.
        expect(new globalThis.WebSocket('wss://example.test/')).toBeInstanceOf(FakeSocket);
        // Nothing connects until the link is started.
        expect(FakeSocket.opened.filter((url) => url.includes('/api/sync'))).toEqual([]);
    });

    it('says on the page that the versions differ when a reload did not fix a mismatch', async () => {
        const reload = vi.fn();
        const { href, protocol, host, hostname, port, origin, pathname, search, hash } = globalThis.location;
        vi.stubGlobal('location', { href, protocol, host, hostname, port, origin, pathname, search, hash, reload });
        // A reload for this mismatch a moment ago.
        globalThis.sessionStorage.setItem('vrcx-sync-mismatch-reload', String(Date.now()));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { installLink, MISMATCH_MESSAGE } = await import('../../../client-web/shims/install-link.ts');
        const link = installLink({ WebSocketImpl: FakeSocket as any });
        await link.start();
        FakeSocket.last.dispatchEvent(new Event('open'));
        FakeSocket.last.dispatchEvent(
            Object.assign(new Event('close'), {
                code: CLOSE_CODES.protocol,
                reason: JSON.stringify({ client: 'older', serverVersion: '20261114.11' })
            })
        );
        await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe(MISMATCH_MESSAGE));
        expect(reload).not.toHaveBeenCalled();
        expect(link.state).toBe('versionMismatch');
        document.querySelector('[role="alert"]')?.remove();
        globalThis.sessionStorage.clear();
        vi.restoreAllMocks();
    });

    it('sends RPC through the link, with the client id', async () => {
        const fetchMock = vi.fn(async () => new Response('{"ok":true,"result":"v"}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const { installLink } = await import('../../../client-web/shims/install-link.ts');
        const { rpcCall, clientId } = await import('../../../client-web/shims/rpc-client.ts');
        installLink({ WebSocketImpl: FakeSocket as any });
        expect(await rpcCall('config', 'getString', ['k'])).toBe('v');
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('/api/rpc');
        expect((init.headers as Record<string, string>)['X-Vrcx-Client']).toBe(clientId);
    });

    it('starts connecting to /api/sync on start, and reconnects at once when the browser is back online', async () => {
        vi.useFakeTimers();
        try {
            const { installLink } = await import('../../../client-web/shims/install-link.ts');
            FakeSocket.opened = [];
            const link = installLink({ WebSocketImpl: FakeSocket as any });
            await link.start();
            expect(FakeSocket.opened).toHaveLength(1);
            expect(FakeSocket.opened[0]).toMatch(new RegExp(`/api/sync\\?protocol=${PROTOCOL}&client=`));
            FakeSocket.last.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
            expect(FakeSocket.opened).toHaveLength(1);
            window.dispatchEvent(new Event('online'));
            expect(FakeSocket.opened).toHaveLength(2);
            link.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('loads the group instances once each sign-in finishes, but not again during a resync, which loads them itself', async () => {
        const { installLink } = await import('../../../client-web/shims/install-link.ts');
        const loadGroupInstances = vi.fn(async () => {});
        installLink({
            WebSocketImpl: FakeSocket as any,
            wrapActions: (actions) => ({ ...actions, loadGroupInstances })
        });
        const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
        watchState.isLoggedIn = true;
        await tick();
        expect(loadGroupInstances).not.toHaveBeenCalled();
        watchState.isFriendsLoaded = true;
        await tick();
        expect(loadGroupInstances).toHaveBeenCalledOnce();

        // A full resync clears and sets "friends loaded" again.
        setResyncing(true);
        watchState.isFriendsLoaded = false;
        await tick();
        watchState.isFriendsLoaded = true;
        await tick();
        setResyncing(false);
        expect(loadGroupInstances).toHaveBeenCalledOnce();

        watchState.isLoggedIn = false;
        watchState.isFriendsLoaded = false;
        await tick();
        watchState.isLoggedIn = true;
        watchState.isFriendsLoaded = true;
        await tick();
        expect(loadGroupInstances).toHaveBeenCalledTimes(2);
    });
});
