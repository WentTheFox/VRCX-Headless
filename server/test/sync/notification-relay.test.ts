import { describe, expect, it, vi } from 'vitest';

import { installNotificationRelay } from '../../src/sync/notification-relay.ts';

describe('notification relay', () => {
    it("publishes the notification once the server's handler has returned", () => {
        const order: string[] = [];
        const store = {
            handlePipelineNotification: vi.fn((_args: unknown) => {
                order.push('handled');
            })
        };
        const publish = vi.fn(() => {
            order.push('published');
        });
        installNotificationRelay(store, publish);
        const json = { id: 'not_1', type: 'requestInvite' };
        store.handlePipelineNotification({ json, params: { notificationId: 'not_1' } });
        expect(order).toEqual(['handled', 'published']);
        expect(publish).toHaveBeenCalledWith({ t: 'notification', json });
    });

    it('still publishes when the handler throws, and passes the throw on', () => {
        const store = {
            handlePipelineNotification: (_args: unknown): unknown => {
                throw new Error('no current user');
            }
        };
        const publish = vi.fn();
        installNotificationRelay(store, publish);
        expect(() => store.handlePipelineNotification({ json: { id: 'not_2' } })).toThrow('no current user');
        expect(publish).toHaveBeenCalledOnce();
    });

    it('runs its check before the handler', () => {
        const order: string[] = [];
        const store = { handlePipelineNotification: (_args: unknown) => void order.push('handled') };
        installNotificationRelay(store, vi.fn(), () => void order.push('checked'));
        store.handlePipelineNotification({ json: { id: 'not_3' } });
        expect(order).toEqual(['checked', 'handled']);
    });

    it('restores the store action', () => {
        const original = vi.fn();
        const store = { handlePipelineNotification: original };
        const restore = installNotificationRelay(store, vi.fn());
        expect(store.handlePipelineNotification).not.toBe(original);
        restore();
        expect(store.handlePipelineNotification).toBe(original);
    });
});
