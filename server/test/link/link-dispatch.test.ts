import { describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { fakeActions, FakeTransport } from './fakes.ts';

async function connected(validate = false) {
    const transport = new FakeTransport();
    const actions = fakeActions();
    const log = { error: vi.fn(), warn: vi.fn() };
    const link = createLink({ transport, actions, clientId: 'client-aaaa', validate, log });
    await link.start();
    transport.hello();
    return { transport, actions, log, link };
}

describe('link dispatch', () => {
    it('hands each message type to its action', async () => {
        const { transport, actions } = await connected();
        const config = { t: 'config', seq: 2, key: 'k', value: 1, removed: false, version: 0, by: null };
        const observed = { t: 'observed', seq: 3, kind: 'groupInstances', items: [{}], by: 'client-bbbb' };
        const notice = { t: 'notice', seq: 5, kind: 'toast', level: 'info', text: 'hi' };
        transport.send({ t: 'vrc', seq: 1, raw: 'frame' });
        transport.send(config);
        transport.send(observed);
        transport.send({ t: 'notification', seq: 4, json: { id: 'not_1' } });
        transport.send(notice);
        transport.send({ t: 'changed', seq: 6, set: 'friendLog', by: null });
        transport.send({ t: 'row', seq: 7, set: 'feed.gps', rows: [{}] });
        expect(actions.applyVrcFrame).toHaveBeenCalledWith('frame');
        expect(actions.applyConfig).toHaveBeenCalledWith(config);
        expect(actions.applyObserved).toHaveBeenCalledWith(observed);
        expect(actions.applyNotification).toHaveBeenCalledWith({ id: 'not_1' });
        expect(actions.applyNotice).toHaveBeenCalledWith(notice);
        expect(actions.applyChanged).toHaveBeenCalledWith({ t: 'changed', seq: 6, set: 'friendLog', by: null });
        expect(actions.applyRow).toHaveBeenCalledWith({ t: 'row', seq: 7, set: 'feed.gps', rows: [{}] });
        expect(transport.closes).toHaveLength(0);
    });

    it('drops config and observed messages this client caused', async () => {
        const { transport, actions, link } = await connected();
        transport.send({ t: 'config', seq: 1, key: 'k', removed: true, version: 0, by: 'client-aaaa' });
        transport.send({ t: 'observed', seq: 2, kind: 'user', items: [], by: 'client-aaaa' });
        expect(actions.applyConfig).not.toHaveBeenCalled();
        expect(actions.applyObserved).not.toHaveBeenCalled();
        expect(link.lastSeq).toBe(2);
    });

    it('adds the client debug state to its own', async () => {
        const transport = new FakeTransport();
        const link = createLink({
            transport,
            actions: fakeActions(),
            clientId: 'client-aaaa',
            debugState: () => ({ unmatchedPushedRows: 3 })
        });
        await link.start();
        transport.hello({ epoch: 'e', seq: 4 });
        expect(link.debugState()).toEqual({ state: 'connected', epoch: 'e', lastSeq: 4, unmatchedPushedRows: 3 });
    });

    it('acknowledges every frame by its length', async () => {
        const { transport } = await connected();
        const before = transport.acked;
        const text = JSON.stringify({ t: 'vrc', seq: 1, raw: 'x' });
        transport.send(text);
        expect(transport.acked - before).toBe(text.length);
    });

    it('with validation, logs and drops a malformed frame instead of throwing', async () => {
        const { transport, actions, log } = await connected(true);
        expect(() => transport.send({ t: 'vrc', seq: 1 })).not.toThrow();
        expect(log.error).toHaveBeenCalled();
        expect(actions.applyVrcFrame).not.toHaveBeenCalled();
        transport.send({ t: 'vrc', seq: 1, raw: 'ok' });
        expect(actions.applyVrcFrame).toHaveBeenCalledWith('ok');
    });

    it('logs a frame that is not JSON', async () => {
        const { transport, log } = await connected();
        transport.send('not json');
        expect(log.error).toHaveBeenCalled();
    });
});
