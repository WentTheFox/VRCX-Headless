/**
 * The link over the desktop's main process (`shared/link/transport-electron.ts`),
 * with a fake `window.vrcxDesktopAgent`.
 */
import { describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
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
        protocol: 1,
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

    it('maps the main process RPC replies', async () => {
        const { agent, link } = await started();
        expect(await link.rpc('config', 'getInt', ['k'])).toBe(7);
        const [body, headers] = agent.rpc.mock.calls[0] as unknown as [string, Record<string, string>];
        expect(JSON.parse(body)).toEqual({ target: 'config', method: 'getInt', args: ['k'] });
        expect(headers).toEqual({ 'X-Vrcx-Client': 'client-aaaa' });
        agent.rpcReply = { transportError: 'refused', error: 'Connection refused' };
        await expect(link.rpc('db', 'x')).rejects.toThrow(/Could not reach/);
        agent.rpcReply = { transportError: 'unknown', error: 'reset' };
        await expect(link.rpc('db', 'x')).rejects.toThrow(/Lost the VRCX server's answer.*reset/);
        agent.rpc.mockRejectedValueOnce(new Error('IPC gone'));
        await expect(link.rpc('db', 'x')).rejects.toThrow(/IPC gone/);
    });

    it('closes through the main process', async () => {
        const { agent, link } = await started();
        link.stop();
        expect(agent.syncClose).toHaveBeenCalled();
    });
});
