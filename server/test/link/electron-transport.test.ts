/**
 * The link over the desktop's main process (`shared/link/transport-electron.ts`),
 * with a fake `window.vrcxDesktopAgent`.
 */
import { describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { PROTOCOL } from '../../../shared/protocol/version.ts';
import {
    createElectronTransport,
    type DesktopRpcReply,
    type SyncEvent
} from '../../../shared/link/transport-electron.ts';
import { fakeActions, quietLog } from './fakes.ts';

function fakeAgent() {
    let listener: ((event: SyncEvent) => void) | null = null;
    const agent = {
        connects: [] as string[],
        acked: 0,
        rpcReply: { httpStatus: 200, body: '{"ok":true,"result":7}' } as DesktopRpcReply,
        syncConnect: vi.fn((query: string) => agent.connects.push(query)),
        syncClose: vi.fn(),
        syncAck: vi.fn((bytes: number) => {
            agent.acked += bytes;
        }),
        onSyncEvent: (callback: (event: SyncEvent) => void) => {
            listener = callback;
        },
        rpc: vi.fn(async () => agent.rpcReply),
        emit: (event: SyncEvent) => listener?.(event),
        get lastQuery() {
            return agent.connects.at(-1);
        }
    };
    return agent;
}

const hello = (fields = {}) =>
    JSON.stringify({
        t: 'hello',
        protocol: PROTOCOL,
        serverVersion: '20261114.10',
        epoch: 'e1',
        seq: 0,
        resumed: false,
        server: 'test',
        ...fields
    });

async function started() {
    const agent = fakeAgent();
    const actions = fakeActions();
    const link = createLink({
        transport: createElectronTransport(agent),
        actions,
        clientId: 'client-aaaa',
        log: quietLog
    });
    await link.start();
    agent.emit({ type: 'open', query: agent.lastQuery });
    agent.emit({ type: 'message', data: hello() });
    return { agent, actions, link };
}

describe('Electron transport', () => {
    it('dispatches frames and acknowledges each by its length', async () => {
        const { agent, actions } = await started();
        const frame = JSON.stringify({ t: 'vrc', seq: 1, raw: 'é' });
        const before = agent.acked;
        agent.emit({ type: 'message', data: frame });
        expect(actions.applyVrcFrame).toHaveBeenCalledWith('é');
        expect(agent.acked - before).toBe(frame.length);
    });

    it("ignores an earlier socket's events, and messages before its own socket opens", async () => {
        vi.useFakeTimers();
        try {
            const { agent, actions, link } = await started();
            const firstQuery = agent.lastQuery;
            // A gap reconnects at once, with a new query (it now resumes).
            agent.emit({ type: 'message', data: JSON.stringify({ t: 'vrc', seq: 5, raw: 'gap' }) });
            await vi.advanceTimersByTimeAsync(0);
            expect(agent.connects).toHaveLength(2);
            expect(agent.lastQuery).not.toBe(firstQuery);
            // The first socket's close and a late message of its own, still in flight.
            agent.emit({ type: 'close', query: firstQuery, code: 1006, reason: '' });
            agent.emit({ type: 'message', data: JSON.stringify({ t: 'vrc', seq: 1, raw: 'late' }) });
            await vi.advanceTimersByTimeAsync(20_000);
            expect(agent.connects).toHaveLength(2);
            expect(actions.applyVrcFrame).not.toHaveBeenCalled();
            agent.emit({ type: 'open', query: agent.lastQuery });
            agent.emit({ type: 'message', data: hello({ resumed: true }) });
            expect(link.state).toBe('connected');
            agent.emit({ type: 'message', data: JSON.stringify({ t: 'vrc', seq: 1, raw: 'replayed' }) });
            expect(actions.applyVrcFrame).toHaveBeenCalledWith('replayed');
            link.stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('enters versionMismatch on the main process gate, and refuses RPC without sending it', async () => {
        const agent = fakeAgent();
        const actions = fakeActions();
        const link = createLink({
            transport: createElectronTransport(agent),
            actions,
            clientId: 'client-aaaa',
            log: quietLog
        });
        await link.start();
        agent.emit({ type: 'versionMismatch', query: agent.lastQuery, client: 'newer', serverVersion: '20261114.9.0' });
        expect(link.state).toBe('versionMismatch');
        expect(actions.onProtocolMismatch).toHaveBeenCalledWith({ client: 'newer', serverVersion: '20261114.9.0' });
        await expect(link.rpc('db', 'x')).rejects.toThrow(/versionMismatch/);
        expect(agent.rpc).not.toHaveBeenCalled();
    });

    it('enters versionMismatch when the main process refuses an RPC for it', async () => {
        const { agent, link } = await started();
        agent.rpcReply = { ok: false, error: 'versionMismatch' };
        await expect(link.rpc('db', 'x')).rejects.toThrow(/newer than the server/);
        expect(link.state).toBe('versionMismatch');
    });

    it('maps the main process RPC replies, and passes the request id', async () => {
        vi.useFakeTimers();
        try {
            const { agent, link } = await started();
            expect(await link.rpc('config', 'getInt', ['k'])).toBe(7);
            const [body, headers] = agent.rpc.mock.calls[0] as unknown as [string, Record<string, string>];
            expect(JSON.parse(body)).toEqual({ target: 'config', method: 'getInt', args: ['k'] });
            expect(headers).toEqual({ 'X-Vrcx-Client': 'client-aaaa', 'X-Vrcx-Request': expect.any(String) });
            // Retried for the whole window, then reported as the last attempt failed.
            const outcomes: [DesktopRpcReply | Error, RegExp][] = [
                [{ transportError: 'refused', error: 'Connection refused' }, /Could not reach/],
                [{ transportError: 'unknown', error: 'reset' }, /Lost the VRCX server's answer.*reset/],
                [new Error('IPC gone'), /IPC gone/]
            ];
            for (const [reply, pattern] of outcomes) {
                if (reply instanceof Error) {
                    agent.rpc.mockImplementation(async () => {
                        throw reply;
                    });
                } else {
                    agent.rpcReply = reply;
                }
                const call = link.rpc('db', 'getX').catch((err: Error) => err);
                await vi.advanceTimersByTimeAsync(61_000);
                expect(((await call) as Error).message).toMatch(pattern);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('closes through the main process', async () => {
        const { agent, link } = await started();
        link.stop();
        expect(agent.syncClose).toHaveBeenCalled();
    });
});
