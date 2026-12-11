/**
 * A client's mirror of the server's temporary auto-accept list
 * (`client-web/shims/temp-auto-accept-core.ts`): the setters call the
 * `tempAutoAccept` target and apply its reply, a reload follows the server,
 * and an older reply never undoes a newer change.
 */
import { describe, expect, it, vi } from 'vitest';

import { createServerTempAutoAccept } from '../../client-web/shims/temp-auto-accept-core.ts';

describe('the client mirror of the temporary auto-accept list', () => {
    it('changes the refs at once and sends the change to the server', async () => {
        const rpc = vi.fn(async (method: string, args: unknown[] = []) =>
            method === 'setUserIds' ? { enabled: false, userIds: args[0] } : { enabled: true, userIds: ['usr_a'] }
        );
        const list = createServerTempAutoAccept(rpc);
        const pending = list.setTempAutoAcceptUserIds(['usr_a', 'usr_a', 7]);
        expect(list.tempAutoAcceptUserIds.value).toEqual(['usr_a']);
        await pending;
        expect(rpc).toHaveBeenCalledWith('setUserIds', [['usr_a']]);
        await list.setTempAutoAcceptEnabled(true);
        expect(rpc).toHaveBeenCalledWith('setEnabled', [true]);
        expect(list.isTempAutoAcceptSender('usr_a')).toBe(true);
        expect(list.isTempAutoAcceptSender('usr_b')).toBe(false);
    });

    it('follows the server when reloaded', async () => {
        const rpc = vi.fn(async () => ({ enabled: true, userIds: ['usr_x'] }));
        const list = createServerTempAutoAccept(rpc);
        await list.restoreTempAutoAccept();
        expect(rpc).toHaveBeenCalledWith('get', []);
        expect(list.tempAutoAcceptEnabled.value).toBe(true);
        expect(list.tempAutoAcceptUserIds.value).toEqual(['usr_x']);
    });

    it('keeps a change made after a reload was sent, rather than the older answer of the reload', async () => {
        let answerGet: (value: unknown) => void = () => {};
        const rpc = vi.fn((method: string) =>
            method === 'get'
                ? new Promise((resolve) => {
                      answerGet = resolve;
                  })
                : Promise.resolve({ enabled: true, userIds: ['usr_a'] })
        );
        const list = createServerTempAutoAccept(rpc);
        const reload = list.restoreTempAutoAccept();
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('get', []));
        await list.setTempAutoAcceptEnabled(true);
        answerGet({ enabled: false, userIds: [] });
        await reload;
        expect(list.tempAutoAcceptEnabled.value).toBe(true);
    });

    it('sends changes one at a time, in order, and reloads only once they are done', async () => {
        const answers: ((value: unknown) => void)[] = [];
        const rpc = vi.fn(
            (method: string, args: unknown[] = []) =>
                new Promise((resolve) => {
                    answers.push(() =>
                        resolve(method === 'get' ? { enabled: false, userIds: [] } : { enabled: args[0], userIds: [] })
                    );
                })
        );
        const list = createServerTempAutoAccept(rpc);
        const enable = list.setTempAutoAcceptEnabled(true);
        const disable = list.setTempAutoAcceptEnabled(false);
        const reload = list.restoreTempAutoAccept();
        // Shown at once, sent one at a time.
        expect(list.tempAutoAcceptEnabled.value).toBe(false);
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
        expect(rpc.mock.calls[0]).toEqual(['setEnabled', [true]]);
        answers[0](undefined);
        await enable;
        // The enable's reply does not undo the disable still to be sent.
        expect(list.tempAutoAcceptEnabled.value).toBe(false);
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
        expect(rpc.mock.calls[1]).toEqual(['setEnabled', [false]]);
        answers[1](undefined);
        await disable;
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
        expect(rpc.mock.calls[2]).toEqual(['get', []]);
        answers[2](undefined);
        await reload;
        expect(list.tempAutoAcceptEnabled.value).toBe(false);
    });

    it('shows what the server last confirmed when a change and the reload after it both fail', async () => {
        let online = true;
        const rpc = vi.fn(async () => {
            if (!online) throw new Error('offline');
            return { enabled: true, userIds: ['usr_a'] };
        });
        const list = createServerTempAutoAccept(rpc);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await list.restoreTempAutoAccept();
        online = false;
        await list.setTempAutoAcceptEnabled(false);
        // Not the unconfirmed "off": the server may still be accepting invite requests.
        expect(list.tempAutoAcceptEnabled.value).toBe(true);
    });

    it('goes back to what the server holds when a change fails', async () => {
        const rpc = vi.fn(async (method: string) => {
            if (method === 'setEnabled') throw new Error('offline');
            return { enabled: false, userIds: [] };
        });
        const list = createServerTempAutoAccept(rpc);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await list.setTempAutoAcceptEnabled(true);
        expect(list.tempAutoAcceptEnabled.value).toBe(false);
    });
});
