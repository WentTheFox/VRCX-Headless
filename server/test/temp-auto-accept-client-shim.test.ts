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

    it('applies only the reply to the latest request', async () => {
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
        await list.setTempAutoAcceptEnabled(true);
        answerGet({ enabled: false, userIds: [] });
        await reload;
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
