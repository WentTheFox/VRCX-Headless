/**
 * What the server did on the user's behalf reaches every client: a toast
 * matching one of the relayed patterns is published as a notice as well as
 * logged; any other toast is only logged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isRelayedToast, setNoticePublisher } from '../src/commit/notices.ts';
import { toast } from '../src/shims/toast.ts';

describe('notices', () => {
    afterEach(() => setNoticePublisher(null));

    it('publishes a matching toast once, with its level and text', () => {
        const publish = vi.fn();
        setNoticePublisher(publish);
        toast.info('Auto invite sent to Bob');
        toast.success('Auto declined friend request from Mallory');
        expect(publish.mock.calls).toEqual([
            [{ t: 'notice', kind: 'toast', level: 'info', text: 'Auto invite sent to Bob' }],
            [{ t: 'notice', kind: 'toast', level: 'success', text: 'Auto declined friend request from Mallory' }]
        ]);
    });

    it('only logs any other toast', () => {
        const publish = vi.fn();
        setNoticePublisher(publish);
        toast.error('WebSocket Error: something');
        toast('Auto invite sent to Bob', { description: 'not at the start' });
        toast.loading('Auto invite sent to Bob');
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish.mock.calls[0][0].level).toBe('info');
    });

    it('publishes nothing before the hub is connected', () => {
        expect(() => toast.info('Auto invite sent to Bob')).not.toThrow();
    });

    it('matches only at the start of the text', () => {
        expect(isRelayedToast('Auto invite sent to Bob')).toBe(true);
        expect(isRelayedToast('Error: Auto invite sent to Bob')).toBe(false);
    });
});
