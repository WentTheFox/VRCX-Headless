import { describe, expect, it, vi } from 'vitest';

import { installPipelineTap, isPipelineUrl } from '../../src/sync/pipeline-tap.ts';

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

    /** A close with no code, as `close()` gives: the event arrives as 1005. */
    close() {
        this.fire('close', { code: 1005 });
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
        notePipelineFrame: vi.fn()
    };
    const restore = installPipelineTap(hub, target);
    return { target, hub, order, restore };
}

describe('pipeline tap', () => {
    it('taps only the sockets its filter names as the pipeline', () => {
        const target = { WebSocket: FakeWebSocket as any };
        const hub = { publish: vi.fn(() => 1), notePipelineFrame: vi.fn() };
        const restore = installPipelineTap(hub, target, (url) => isPipelineUrl(url, 'wss://pipeline.vrchat.cloud'));
        new target.WebSocket('wss://elsewhere.example/socket').fire('message', { data: 'not-vrchat' });
        new target.WebSocket('wss://pipeline.vrchat.cloud/?auth=t').fire('message', { data: 'frame' });
        expect(hub.publish).toHaveBeenCalledExactlyOnceWith({ t: 'vrc', raw: 'frame' });
        expect(hub.notePipelineFrame).toHaveBeenCalledOnce();
        restore();
    });

    it('compares a socket with the pipeline by origin', () => {
        expect(isPipelineUrl('wss://pipeline.vrchat.cloud/?auth=x', 'wss://pipeline.vrchat.cloud')).toBe(true);
        expect(isPipelineUrl('wss://pipeline.vrchat.cloud.evil/', 'wss://pipeline.vrchat.cloud')).toBe(false);
        expect(isPipelineUrl('not a url', 'wss://pipeline.vrchat.cloud')).toBe(false);
    });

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

    it('does not relay a notification frame, which the server handles and sends on itself', () => {
        const { target, hub } = setUp();
        const socket = new target.WebSocket('wss://pipeline');
        const raw = JSON.stringify({ type: 'notification', content: '{"id":"not_1"}' });
        socket.fire('message', { data: raw });
        expect(hub.publish).not.toHaveBeenCalled();
        expect(hub.notePipelineFrame).toHaveBeenCalledOnce();
    });

    it('relays a type the policy does not list, and one that is not JSON', () => {
        const { target, hub } = setUp();
        const socket = new target.WebSocket('wss://pipeline');
        socket.fire('message', { data: '{"type":"brand-new-type"}' });
        socket.fire('message', { data: 'not json' });
        expect(hub.publish).toHaveBeenCalledTimes(2);
    });

    it('wraps the constructor it found, and restores it', () => {
        const { target, restore } = setUp();
        expect(new target.WebSocket('wss://x')).toBeInstanceOf(FakeWebSocket);
        restore();
        expect(target.WebSocket).toBe(FakeWebSocket);
    });
});
