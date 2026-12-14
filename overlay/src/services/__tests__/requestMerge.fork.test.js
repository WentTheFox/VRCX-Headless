/**
 * GET request merging must tell a login's Basic auth apart from the session
 * cookie: both hit `auth/user`, but they answer for different accounts. A
 * resync's pending cookie request used to take a concurrent manual login's
 * Basic request, so the login never reached VRChat and no account switched.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('vue-sonner', () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() }
}));
vi.mock('../../plugins/router.js', () => ({
    router: { beforeEach: vi.fn(), push: vi.fn() },
    initRouter: vi.fn()
}));
vi.mock('../webapi.js', () => ({ default: { execute: mocks.execute } }));
vi.mock('../../stores', () => ({
    useAuthStore: () => ({ handleLogoutEvent: vi.fn(), handleAutoLogin: vi.fn(), twoFactorAuthDialogVisible: false }),
    useModalStore: () => ({ alert: vi.fn() }),
    useNotificationStore: () => ({ expireNotification: vi.fn() }),
    useUpdateLoopStore: () => ({ setNextGroupInstanceRefresh: vi.fn() })
}));
vi.mock('../../coordinators/userCoordinator', () => ({ getCurrentUser: vi.fn() }));

import { request } from '../request.js';

describe('GET request merging', () => {
    afterEach(() => {
        mocks.execute.mockReset();
    });

    test('keeps requests with different Authorization headers apart and merges equal ones', async () => {
        const pending = [];
        mocks.execute.mockImplementation(
            () =>
                new Promise((resolve) => {
                    pending.push(resolve);
                })
        );

        const first = request('test/merge', { method: 'GET', headers: { Authorization: 'Basic one' } });
        const second = request('test/merge', { method: 'GET', headers: { Authorization: 'Basic two' } });
        const again = request('test/merge', { method: 'GET', headers: { authorization: 'Basic one' } });
        expect(mocks.execute).toHaveBeenCalledTimes(2);

        pending[0]({ status: 200, data: JSON.stringify({ who: 'one' }) });
        pending[1]({ status: 200, data: JSON.stringify({ who: 'two' }) });
        await expect(Promise.all([first, second, again])).resolves.toEqual([
            { who: 'one' },
            { who: 'two' },
            { who: 'one' }
        ]);
    });
});
