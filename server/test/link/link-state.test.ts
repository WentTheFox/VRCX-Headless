import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { PROTOCOL } from '../../../shared/protocol/version.ts';
import { fakeActions, FakeTransport, quietLog } from './fakes.ts';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

function setUp(random = () => 0.5) {
    const transport = new FakeTransport();
    const actions = fakeActions();
    const link = createLink({ transport, actions, clientId: 'client-aaaa', random, log: quietLog });
    return { transport, actions, link };
}

describe('link state', () => {
    it('connects with the protocol and client id, and no epoch the first time', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        expect(Object.fromEntries(transport.lastQuery)).toEqual({ protocol: String(PROTOCOL), client: 'client-aaaa' });
        expect(actions.onStateChange).toHaveBeenLastCalledWith('connecting');
        transport.hello({ seq: 7 });
        expect(link.state).toBe('connected');
        expect(actions.setPipelineConnected).toHaveBeenLastCalledWith(true);
        // A first connection before sign-in resyncs nothing: the sign-in loads the state.
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).not.toHaveBeenCalled();
    });

    it('resyncs on a first connection when already signed in', async () => {
        const { transport, link, actions } = setUp();
        actions.isSignedIn.mockReturnValue(true);
        await link.start();
        transport.hello({ seq: 7 });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(1);
        expect(actions.setResyncing.mock.calls).toEqual([[true], [false]]);
    });

    it('resumes with the epoch and the last seq', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello({ seq: 3 });
        transport.send({ t: 'vrc', seq: 4, raw: 'a' });
        transport.closeFromServer(1006);
        expect(link.state).toBe('reconnecting');
        expect(actions.setPipelineConnected).toHaveBeenLastCalledWith(false);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(Object.fromEntries(transport.lastQuery)).toEqual({
            protocol: String(PROTOCOL),
            client: 'client-aaaa',
            epoch: 'epoch-1',
            after: '4'
        });
        transport.hello({ seq: 4, resumed: true });
        expect(actions.rereadConfig).not.toHaveBeenCalled();
    });

    it('resyncs once when a later connection cannot resume', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello();
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        transport.hello({ epoch: 'epoch-2', seq: 50, resumed: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(1);
        expect(link.lastSeq).toBe(50);
        expect(link.epoch).toBe('epoch-2');
    });

    it('resyncs once when a refused resume and a requested resync report the same gap', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello();
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(1_000);
        transport.hello({ epoch: 'epoch-2', seq: 50, resumed: false });
        await vi.advanceTimersByTimeAsync(0);
        link.requestResync();
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(1);
        // Something new arrived: the next gap resyncs again.
        transport.send({ t: 'vrc', seq: 51, raw: 'x' });
        link.requestResync();
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(2);
    });

    it('never runs two resyncs at once; a trigger during one rebuilds again before delivering', async () => {
        let finish: () => void = () => {};
        const transport = new FakeTransport();
        const actions = fakeActions({
            rereadConfig: vi.fn(
                () =>
                    new Promise<void>((resolve) => {
                        finish = resolve;
                    })
            )
        });
        const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog });
        await link.start();
        transport.hello();
        link.requestResync();
        await vi.advanceTimersByTimeAsync(0);
        transport.send({ t: 'vrc', seq: 1, raw: 'x' });
        link.requestResync();
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(1);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(2);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        // The frame arrived before the second reload started, which read what it describes.
        expect(actions.applyVrcFrame).not.toHaveBeenCalled();
        expect(actions.setResyncing.mock.calls).toEqual([[true], [false]]);
    });

    it('backs off 1 s doubling to 10 s, with jitter, and resets on hello', async () => {
        const { transport, link } = setUp(() => 1);
        await link.start();
        const delays: number[] = [];
        for (let i = 0; i < 6; i++) {
            const opensBefore = transport.opens.length;
            transport.closeFromServer(1006);
            let waited = 0;
            while (transport.opens.length === opensBefore) {
                await vi.advanceTimersByTimeAsync(100);
                waited += 100;
            }
            delays.push(waited);
        }
        // random() = 1 is the full +20%.
        expect(delays).toEqual([1200, 2400, 4800, 9600, 12000, 12000]);
        transport.hello();
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(1_100);
        expect(transport.opens).toHaveLength(7);
        await vi.advanceTimersByTimeAsync(100);
        expect(transport.opens).toHaveLength(8);
    });

    it('reconnects after 45 s with nothing received', async () => {
        const { transport, link } = setUp();
        await link.start();
        transport.hello();
        await vi.advanceTimersByTimeAsync(44_000);
        transport.send({ t: 'hb', seq: 0 });
        await vi.advanceTimersByTimeAsync(44_000);
        expect(transport.opens).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(transport.closes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10);
        expect(transport.opens).toHaveLength(2);
    });

    it('reconnects after 4001, 4003 and 4006', async () => {
        const { transport, link } = setUp();
        await link.start();
        for (const code of [4001, 4003]) {
            transport.hello();
            transport.closeFromServer(code);
            await vi.advanceTimersByTimeAsync(1_200);
        }
        transport.hello();
        transport.closeFromServer(4006);
        // The account switch reconnects at once, then rebuilds in the new epoch.
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.opens).toHaveLength(4);
        transport.hello({ epoch: 'epoch-2', seq: 0, resumed: false });
        expect(link.epoch).toBe('epoch-2');
        expect(link.state).toBe('connected');
    });

    it('rebuilds after an account-switch close (4006) in the new epoch', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello({ seq: 3 });
        transport.send({ t: 'vrc', seq: 4, raw: 'old' });
        transport.closeFromServer(4006, 'Account changed');
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.opens).toHaveLength(2);
        expect(Object.fromEntries(transport.lastQuery)).toEqual({
            protocol: String(PROTOCOL),
            client: 'client-aaaa',
            epoch: 'epoch-1',
            after: '4'
        });
        transport.hello({ epoch: 'epoch-2', seq: 0, resumed: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions.rereadConfig).toHaveBeenCalledTimes(1);
        expect(link.epoch).toBe('epoch-2');
        expect(link.lastSeq).toBe(0);
    });

    it('stops, says so and refuses RPC when another connection takes its client id (4004)', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello();
        transport.closeFromServer(4004);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(transport.opens).toHaveLength(1);
        expect(link.state).toBe('stopped');
        expect(actions.toast).toHaveBeenCalledWith('warning', expect.stringContaining('Reload'));
        await expect(link.rpc('db', 'x')).rejects.toThrow(/stopped/);
        expect(transport.rpcCalls).toEqual([]);
    });

    it('stops and reports a session that ended (4005)', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello();
        transport.closeFromServer(4005);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(transport.opens).toHaveLength(1);
        expect(actions.onSessionEnded).toHaveBeenCalledTimes(1);
    });

    it('enters versionMismatch on 4002, reports the reason, and refuses RPC without sending', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.closeFromServer(4002, JSON.stringify({ client: 'newer', serverVersion: '20261114.9' }));
        expect(link.state).toBe('versionMismatch');
        expect(actions.onProtocolMismatch).toHaveBeenCalledWith({ client: 'newer', serverVersion: '20261114.9' });
        await expect(link.rpc('db', 'x', [])).rejects.toThrow(/versionMismatch/);
        expect(transport.rpcCalls).toEqual([]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(transport.opens).toHaveLength(1);
    });

    it('treats a hello with another protocol as a mismatch', async () => {
        const { transport, link, actions } = setUp();
        await link.start();
        transport.hello({ protocol: PROTOCOL + 1 });
        expect(link.state).toBe('versionMismatch');
        expect(actions.onProtocolMismatch).toHaveBeenCalledWith({ client: 'older', serverVersion: '20261114.10' });
    });

    it('reconnects at once when nudged while waiting', async () => {
        const { transport, link } = setUp();
        await link.start();
        transport.closeFromServer(1006);
        link.nudge();
        expect(transport.opens).toHaveLength(2);
    });
});

describe('link rpc', () => {
    it('sends the call with the client id and decodes the reply', async () => {
        const { transport, link } = setUp();
        transport.rpcResult = {
            kind: 'reply',
            status: 200,
            body: JSON.stringify({ ok: true, result: { __rpcType: 'Set', values: [1] } })
        };
        const result = await link.rpc('db', 'lookup', [new Map([['a', 1]])]);
        expect(result).toEqual(new Set([1]));
        expect(transport.rpcCalls[0].headers).toEqual({
            'X-Vrcx-Client': 'client-aaaa',
            'X-Vrcx-Request': expect.stringMatching(/^[0-9a-f-]{36}$/)
        });
        expect(JSON.parse(transport.rpcCalls[0].body)).toEqual({
            target: 'db',
            method: 'lookup',
            args: [{ __rpcType: 'Map', entries: [['a', 1]] }]
        });
    });

    it('reports 401, 413, an error reply and a reply that is not JSON at once', async () => {
        const { transport, link } = setUp();
        const cases: [typeof transport.rpcResult, RegExp][] = [
            [{ kind: 'reply', status: 401, body: '' }, /Not authenticated/],
            [{ kind: 'reply', status: 413, body: '' }, /too large/],
            [{ kind: 'reply', status: 200, body: '{"ok":false,"error":"nope"}' }, /nope/],
            [{ kind: 'reply', status: 400, body: '<html>' }, /without JSON/]
        ];
        for (const [result, pattern] of cases) {
            transport.rpcResult = result;
            await expect(link.rpc('db', 'x')).rejects.toThrow(pattern);
        }
    });
});
