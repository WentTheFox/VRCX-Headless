import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { fakeActions, FakeTransport, quietLog } from './fakes.ts';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

async function connected() {
    const transport = new FakeTransport();
    const actions = fakeActions();
    const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog });
    await link.start();
    transport.hello({ seq: 10 });
    return { transport, actions, link };
}

describe('link gaps', () => {
    it('closes and reconnects at once, after the last seq it applied, when a seq is skipped', async () => {
        const { transport, actions } = await connected();
        transport.send({ t: 'vrc', seq: 11, raw: 'a' });
        transport.send({ t: 'vrc', seq: 13, raw: 'c' });
        expect(actions.applyVrcFrame.mock.calls).toEqual([['a']]);
        expect(transport.closes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.lastQuery.get('after')).toBe('11');
    });

    it('does the same when a heartbeat is ahead of what arrived', async () => {
        const { transport } = await connected();
        transport.send({ t: 'hb', seq: 12 });
        expect(transport.closes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.lastQuery.get('after')).toBe('10');
    });

    it('accepts a heartbeat that matches', async () => {
        const { transport } = await connected();
        transport.send({ t: 'hb', seq: 10 });
        expect(transport.closes).toHaveLength(0);
    });

    it('does not dispatch a duplicate again', async () => {
        const { transport, actions } = await connected();
        transport.send({ t: 'vrc', seq: 11, raw: 'a' });
        transport.send({ t: 'vrc', seq: 11, raw: 'a' });
        transport.send({ t: 'vrc', seq: 9, raw: 'old' });
        expect(actions.applyVrcFrame).toHaveBeenCalledTimes(1);
        expect(transport.closes).toHaveLength(0);
    });
});
