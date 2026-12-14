import { describe, expect, it, vi } from 'vitest';

import { createBrowserTransport } from '../../../shared/link/transport-browser.ts';

class FakeSocket extends EventTarget {
    static last: FakeSocket;
    readyState = 0;
    closedWith: number | undefined | null = null;

    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
        FakeSocket.last = this;
    }

    close(code?: number) {
        this.closedWith = code;
        this.readyState = 3;
    }

    fire(type: string, init: Record<string, unknown> = {}) {
        this.dispatchEvent(Object.assign(new Event(type), init));
    }
}

describe('browser transport', () => {
    it('opens /api/sync on the page origin and reports only the current socket', () => {
        const transport = createBrowserTransport({ origin: 'https://vrcx.test', WebSocketImpl: FakeSocket as any });
        const events: string[] = [];
        const handlers = {
            open: () => events.push('open'),
            message: (text: string) => events.push(`message ${text}`),
            close: (code: number) => events.push(`close ${code}`)
        };
        transport.open('protocol=1&client=client-aaaa', handlers);
        const first = FakeSocket.last;
        expect(first.url).toBe('wss://vrcx.test/api/sync?protocol=1&client=client-aaaa');
        first.fire('open');
        first.fire('message', { data: 'a' });
        transport.open('protocol=1&client=client-aaaa', handlers);
        expect(first.closedWith).toBeUndefined();
        first.fire('message', { data: 'stale' });
        first.fire('close', { code: 1006, reason: '' });
        FakeSocket.last.fire('close', { code: 4001, reason: '' });
        expect(events).toEqual(['open', 'message a', 'close 4001']);
        transport.ack(10);
    });

    it('posts RPC same-origin, and maps a network failure to unknown', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const transport = createBrowserTransport({ origin: '', WebSocketImpl: FakeSocket as any, fetchImpl });
        expect(await transport.rpc('{}', { 'X-Vrcx-Client': 'client-aaaa' }, { timeoutMs: 1000 })).toEqual({
            kind: 'reply',
            status: 200,
            body: '{"ok":true}'
        });
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/rpc');
        expect(init).toMatchObject({
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-Vrcx-Client': 'client-aaaa' },
            body: '{}'
        });
        expect(await transport.rpc('{}', {}, { timeoutMs: 1000 })).toEqual({
            kind: 'unknown',
            error: 'Failed to fetch'
        });
    });

    it('maps a refused connection or failed lookup that fetch names to refused, and sends no timeout when asked', async () => {
        const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        const lookup = Object.assign(new TypeError('fetch failed'), {
            cause: { errors: [{ code: 'ETIMEDOUT' }, { code: 'ENOTFOUND' }] }
        });
        const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        const fetchImpl = vi
            .fn()
            .mockRejectedValueOnce(refused)
            .mockRejectedValueOnce(lookup)
            .mockRejectedValueOnce(reset)
            .mockResolvedValueOnce(new Response('{}', { status: 200 }));
        const transport = createBrowserTransport({ origin: '', WebSocketImpl: FakeSocket as any, fetchImpl });
        expect(await transport.rpc('{}', {}, { timeoutMs: 1000 })).toEqual({ kind: 'refused' });
        expect(await transport.rpc('{}', {}, { timeoutMs: 1000 })).toEqual({ kind: 'refused' });
        expect(await transport.rpc('{}', {}, { timeoutMs: 1000 })).toMatchObject({ kind: 'unknown' });
        await transport.rpc('{}', {}, { timeoutMs: null });
        expect(fetchImpl.mock.calls[0][1].signal).toBeDefined();
        expect(fetchImpl.mock.calls[3][1].signal).toBeUndefined();
    });
});
