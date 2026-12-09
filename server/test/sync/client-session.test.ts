import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientSession } from '../../src/sync/client-session.ts';
import { FakeSocket } from './fake-socket.ts';

const MiB = 1024 * 1024;

function session(socket: FakeSocket, replay: { seq: number; text: string; bytes: number }[] = [], lastSeq = 0) {
    return new ClientSession({
        socket,
        clientId: 'client-aaaa',
        hello: JSON.stringify({ t: 'hello' }),
        replay: replay.map((entry) => ({ ...entry, at: 0 })),
        lastSeq: () => lastSeq,
        onClose: () => {}
    });
}

const entry = (seq: number, bytes = 10) => ({ seq, text: JSON.stringify({ t: 'vrc', seq }), bytes });

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('client session', () => {
    it('sends hello, then the replay while the buffer is under 1 MiB', () => {
        const socket = new FakeSocket();
        session(socket, [entry(1), entry(2)]);
        expect(socket.frames().map((f) => f.t + (f.seq ?? ''))).toEqual(['hello', 'vrc1', 'vrc2']);
    });

    it('waits for the buffer to drain below 1 MiB before writing more of the replay', () => {
        const socket = new FakeSocket();
        socket.bufferedAmount = MiB;
        const s = session(socket, [entry(1), entry(2)]);
        expect(socket.sent).toHaveLength(1);
        expect(s.replaying).toBe(true);
        vi.advanceTimersByTime(50);
        expect(socket.sent).toHaveLength(1);
        socket.bufferedAmount = MiB - 1;
        vi.advanceTimersByTime(10);
        expect(socket.frames().map((f) => f.seq)).toEqual([undefined, 1, 2]);
        expect(s.replaying).toBe(false);
    });

    it('queues live messages behind the replay, in order', () => {
        const socket = new FakeSocket();
        socket.bufferedAmount = MiB;
        const s = session(socket, [entry(1), entry(2)]);
        s.send(JSON.stringify({ t: 'vrc', seq: 3 }));
        expect(socket.sent).toHaveLength(1);
        socket.bufferedAmount = 0;
        vi.advanceTimersByTime(10);
        expect(
            socket
                .frames()
                .slice(1)
                .map((f) => f.seq)
        ).toEqual([1, 2, 3]);
        s.send(JSON.stringify({ t: 'vrc', seq: 4 }));
        expect(socket.frames().at(-1).seq).toBe(4);
    });

    it('closes a slow consumer with 4001 past 8 MiB, not counting the replay still buffered', () => {
        const socket = new FakeSocket();
        const s = session(socket, [entry(1, 6 * MiB)]);
        // All of the replay is still in the socket's buffer, plus 3 MiB of live messages.
        socket.bufferedAmount = 6 * MiB + 3 * MiB + 20;
        s.send('{"t":"vrc","seq":2}', 3 * MiB);
        expect(socket.closedWith).toBeNull();
        expect(s.backlogBytes()).toBeLessThan(8 * MiB);
        socket.bufferedAmount = 6 * MiB + 9 * MiB;
        s.send('{"t":"vrc","seq":3}', 6 * MiB);
        expect(socket.closedWith?.code).toBe(4001);
        expect(s.closed).toBe(true);
    });

    it('sends a heartbeat with the last seq after 15 s with nothing sent', () => {
        const socket = new FakeSocket();
        const s = session(socket, [], 42);
        vi.advanceTimersByTime(14_000);
        s.send(JSON.stringify({ t: 'vrc', seq: 42 }));
        vi.advanceTimersByTime(14_000);
        expect(socket.frames().some((f) => f.t === 'hb')).toBe(false);
        vi.advanceTimersByTime(1_000);
        expect(socket.frames().at(-1)).toEqual({ t: 'hb', seq: 42 });
    });

    it('holds the heartbeat while a replay is waiting', () => {
        const socket = new FakeSocket();
        socket.bufferedAmount = MiB;
        session(socket, [entry(1)], 1);
        vi.advanceTimersByTime(16_000);
        expect(socket.frames().some((f) => f.t === 'hb')).toBe(false);
    });

    it('pings every 20 s and terminates a client that does not answer in 10 s', () => {
        const socket = new FakeSocket();
        const closed = vi.fn();
        const s = new ClientSession({
            socket,
            clientId: 'client-aaaa',
            hello: '{}',
            replay: [],
            lastSeq: () => 0,
            onClose: closed
        });
        vi.advanceTimersByTime(20_000);
        expect(socket.pings).toBe(1);
        socket.emit('pong');
        vi.advanceTimersByTime(20_000);
        expect(socket.pings).toBe(2);
        expect(socket.terminated).toBe(false);
        vi.advanceTimersByTime(10_000);
        expect(socket.terminated).toBe(true);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(s.closed).toBe(true);
    });

    it('drops the client on a socket error rather than leaving it unheard', () => {
        const socket = new FakeSocket();
        const closed = vi.fn();
        const s = new ClientSession({
            socket,
            clientId: 'client-aaaa',
            hello: '{}',
            replay: [],
            lastSeq: () => 0,
            onClose: closed
        });
        socket.emit('error', new Error('Max payload size exceeded'));
        expect(socket.terminated).toBe(true);
        expect(s.closed).toBe(true);
        expect(closed).toHaveBeenCalledTimes(1);
    });

    it('sends nothing once closed', () => {
        const socket = new FakeSocket();
        const s = session(socket);
        s.close(4003);
        s.send('{}');
        expect(socket.sent).toHaveLength(1);
    });
});
