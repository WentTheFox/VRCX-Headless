/**
 * A request's error toast while a client rebuilds after a sync gap: shown, so
 * a request the user made then does not fail silently, but in one shared
 * toast, so a failed rebuild does not show one per request.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('vue-sonner', () => ({ toast: { error: mocks.toastError } }));
// As upstream's own request test does: the router pulls in i18n before it is set up.
vi.mock('../../plugins/router.js', () => ({
    router: { beforeEach: vi.fn(), push: vi.fn() },
    initRouter: vi.fn()
}));

import { setResyncing } from '../../shared/utils/resyncState';
import { $throw } from '../request.js';

describe('a request error during a resync', () => {
    afterEach(() => {
        setResyncing(false);
        mocks.toastError.mockClear();
    });

    test('shares one toast while the rebuild runs, and gets one of its own otherwise', () => {
        setResyncing(true);
        expect(() => $throw(500, 'Internal Server Error', 'auth/user/friends')).toThrow();
        expect(() => $throw(500, 'Internal Server Error', 'auth/user/favorites')).toThrow();
        expect(mocks.toastError).toHaveBeenCalledTimes(2);
        const ids = mocks.toastError.mock.calls.map(([, options]) => options.id);
        expect(ids[0]).toBeDefined();
        expect(ids[1]).toBe(ids[0]);

        setResyncing(false);
        expect(() => $throw(500, 'Internal Server Error', 'auth/user/friends')).toThrow();
        expect(mocks.toastError.mock.calls[2][1].id).toBeUndefined();
    });
});
