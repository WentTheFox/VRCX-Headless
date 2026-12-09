import { describe, expect, it, vi } from 'vitest';

import { installPipelineTap } from '../../src/sync/pipeline-tap.ts';

/**
 * A WebSocket stand-in whose events the test fires. As with the real IDL
 * attribute, `onmessage` takes its place among the listeners when it is
 * first assigned.
 */
class FakeWebSocket extends EventTarget {
    #onmessage: ((event: MessageEvent) => void) | null = null;
    #attached = false;

    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
    }

    get onmessage() {
        return this.#onmessage;
    }

    set onmessage(handler) {
        this.#onmessage = handler;
        if (!this.#attached) {
            this.#attached = true;
            this.addEventListener('message', (event) => this.#onmessage?.(event as MessageEvent));
        }
    }

    fire(type: string, init: Record<string, unknown> = {}) {
        this.dispatchEvent(Object.assign(new Event(type), init));
    }
}

function setUp() {
    const target = { WebSocket: FakeWebSocket as any };
    const order: string[] = [];
    const hub = {
        publish: vi.fn((message) => {
            order.push(`publish ${message.raw}`);
            return 1;
        }),
        onResyncNeeded: vi.fn(),
        notePipelineFrame: vi.fn()
    };
    const restore = installPipelineTap(hub, target);
    return { target, hub, order, restore };
}

describe('pipeline tap', () => {
    it('publishes a frame as vrc before the socket handles it', () => {
        const { target, hub, order } = setUp();
        const socket = new target.WebSocket('wss://pipeline');
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage; the order against it is the point
        socket.onmessage = (event: MessageEvent) => order.push(`handled ${event.data}`);
        socket.fire('message', { data: 'frame-1' });
        expect(hub.publish).toHaveBeenCalledWith({ t: 'vrc', raw: 'frame-1' });
        expect(order).toEqual(['publish frame-1', 'handled frame-1']);
        expect(hub.notePipelineFrame).toHaveBeenCalledOnce();
    });

    it('relays a notification frame as it arrived while the server does not handle notifications itself', () => {
        const { target, hub } = setUp();
        const socket = new target.WebSocket('wss://pipeline');
        const raw = JSON.stringify({ type: 'notification', content: '{"id":"not_1"}' });
        socket.fire('message', { data: raw });
        expect(hub.publish).toHaveBeenCalledWith({ t: 'vrc', raw });
        expect(hub.publish.mock.calls.some(([message]) => message.t === 'notification')).toBe(false);
    });

    it('relays a type the policy does not list, and one that is not JSON', () => {
        const { target, hub } = setUp();
        const socket = new target.WebSocket('wss://pipeline');
        socket.fire('message', { data: '{"type":"brand-new-type"}' });
        socket.fire('message', { data: 'not json' });
        expect(hub.publish).toHaveBeenCalledTimes(2);
    });

    it('asks for a resync when a socket opens after one closed unexpectedly', () => {
        const { target, hub } = setUp();
        const first = new target.WebSocket('wss://pipeline');
        first.fire('open');
        expect(hub.onResyncNeeded).not.toHaveBeenCalled();
        first.fire('close', { code: 1006 });
        const second = new target.WebSocket('wss://pipeline');
        second.fire('open');
        expect(hub.onResyncNeeded).toHaveBeenCalledWith('pipeline');
    });

    it('does not after a clean close', () => {
        const { target, hub } = setUp();
        // 1005 is upstream's own closeWebSocket(), on a logout; the sign-in after it is reported elsewhere.
        for (const code of [1000, 1001, 1005]) {
            const socket = new target.WebSocket('wss://pipeline');
            socket.fire('open');
            socket.fire('close', { code });
        }
        new target.WebSocket('wss://pipeline').fire('open');
        expect(hub.onResyncNeeded).not.toHaveBeenCalled();
    });

    it('wraps the constructor it found, and restores it', () => {
        const { target, restore } = setUp();
        expect(new target.WebSocket('wss://x')).toBeInstanceOf(FakeWebSocket);
        restore();
        expect(target.WebSocket).toBe(FakeWebSocket);
    });
});
