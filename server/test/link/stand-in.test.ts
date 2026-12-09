// oxlint-disable unicorn/prefer-add-event-listener -- upstream's websocket.js assigns the on- handlers, so the stand-in is tested that way
import { describe, expect, it, vi } from 'vitest';

import { createPipelineStandIn, STAND_IN_SENTINEL } from '../../../shared/link/stand-in.ts';

class NativeSocket {
    readonly url: string;
    readonly protocols: unknown;

    constructor(url: string, protocols?: unknown) {
        this.url = url;
        this.protocols = protocols;
    }
}

function setUp(now = () => 0) {
    const onHoldOverflow = vi.fn();
    const standIn = createPipelineStandIn({
        NativeWebSocket: NativeSocket,
        onHoldOverflow,
        now,
        limits: { maxAgeMs: 1_000, maxBytes: 10 }
    });
    return { standIn, onHoldOverflow };
}

const tick = () => new Promise((resolve) => queueMicrotask(() => resolve(undefined)));

describe('pipeline stand-in', () => {
    it('opens once, on the next microtask, and delivers frames', async () => {
        const { standIn } = setUp();
        const socket: any = new standIn.WebSocket(`${STAND_IN_SENTINEL}/?auth=headless`);
        const onopen = vi.fn();
        const onmessage = vi.fn();
        socket.onopen = onopen;
        socket.onmessage = onmessage;
        expect(socket.readyState).toBe(0);
        await tick();
        expect(socket.readyState).toBe(1);
        expect(onopen).toHaveBeenCalledTimes(1);
        standIn.deliver('a');
        expect(onmessage).toHaveBeenCalledWith({ data: 'a' });
    });

    it('never closes on its own; upstream close() fires onclose with 1000, once', async () => {
        const { standIn } = setUp();
        const socket: any = new standIn.WebSocket(STAND_IN_SENTINEL);
        const onclose = vi.fn(() => socket.close());
        socket.onclose = onclose;
        await tick();
        expect(onclose).not.toHaveBeenCalled();
        socket.close();
        expect(onclose).toHaveBeenCalledTimes(1);
        expect(onclose).toHaveBeenCalledWith({ code: 1000, reason: '', wasClean: true });
        expect(standIn.isOpen()).toBe(false);
    });

    it('gives any other address a real socket', () => {
        const { standIn } = setUp();
        const socket = new standIn.WebSocket('wss://example.test/', ['p']);
        expect(socket).toBeInstanceOf(NativeSocket);
        expect((socket as unknown as NativeSocket).protocols).toEqual(['p']);
    });

    it('holds frames until a socket opens, then delivers them in order', async () => {
        const { standIn } = setUp();
        standIn.deliver('a');
        standIn.deliver('b');
        const socket: any = new standIn.WebSocket(STAND_IN_SENTINEL);
        const seen: string[] = [];
        socket.onmessage = ({ data }) => seen.push(data);
        await tick();
        standIn.deliver('c');
        expect(seen).toEqual(['a', 'b', 'c']);
    });

    it('drops a hold past its size and asks for a catch-up when it opens', async () => {
        const { standIn, onHoldOverflow } = setUp();
        standIn.deliver('12345');
        standIn.deliver('678901');
        expect(standIn.heldCount()).toBe(0);
        standIn.deliver('late');
        const socket: any = new standIn.WebSocket(STAND_IN_SENTINEL);
        socket.onmessage = vi.fn();
        await tick();
        expect(onHoldOverflow).toHaveBeenCalledTimes(1);
        expect(socket.onmessage).not.toHaveBeenCalled();
    });

    it('drops a hold past its age', async () => {
        let now = 0;
        const { standIn, onHoldOverflow } = setUp(() => now);
        standIn.deliver('a');
        now = 2_000;
        standIn.deliver('b');
        expect(new standIn.WebSocket(STAND_IN_SENTINEL)).toBeDefined();
        await tick();
        expect(onHoldOverflow).toHaveBeenCalledTimes(1);
    });

    it('holds frames while upstream has closed and not reopened', async () => {
        const { standIn } = setUp();
        const first: any = new standIn.WebSocket(STAND_IN_SENTINEL);
        await tick();
        first.close();
        standIn.deliver('between');
        const second: any = new standIn.WebSocket(STAND_IN_SENTINEL);
        second.onmessage = vi.fn();
        await tick();
        expect(second.onmessage).toHaveBeenCalledWith({ data: 'between' });
    });
});
