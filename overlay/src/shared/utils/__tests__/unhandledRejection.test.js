import { describe, expect, test, vi } from 'vitest';

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../plugins/i18n', () => ({ i18n: { global: { t: (key) => key } } }));
vi.mock('../../../stores', () => ({
    useAuthStore: vi.fn(),
    useModalStore: vi.fn(),
    useNotificationStore: vi.fn(),
    useUpdateLoopStore: vi.fn()
}));
vi.mock('../../../coordinators/userCoordinator', () => ({ getCurrentUser: vi.fn() }));

import { $throw } from '../../../services/request.js';
import { shouldReportUnhandledRejection } from '../unhandledRejection.js';

/**
 * @param {number} code
 * @param {string} error
 * @param {string} endpoint
 */
function thrownBy(code, error, endpoint) {
    try {
        $throw(code, error, endpoint);
    } catch (err) {
        return err;
    }
    throw new Error('$throw did not throw');
}

describe('shouldReportUnhandledRejection', () => {
    test('skips a request error that $throw hid on purpose', () => {
        const err = thrownBy(404, "Can't find group!", 'groups/grp_123');
        expect(shouldReportUnhandledRejection(err)).toBe(false);
    });

    test('skips a request error that $throw already toasted', () => {
        const err = thrownBy(500, 'boom', 'users/usr_123/friends');
        expect(shouldReportUnhandledRejection(err)).toBe(false);
    });

    test('skips a request error whose status is not a number', () => {
        const err = thrownBy(undefined, 'upload failed', 'file/file_123/1/file/finish');
        expect(shouldReportUnhandledRejection(err)).toBe(false);
    });

    test('reports a plain error that only looks like a request error', () => {
        const err = Object.assign(new Error('rpc'), { status: 500, endpoint: 'x' });
        expect(shouldReportUnhandledRejection(err)).toBe(true);
    });

    test('skips errors flagged alreadyToasted', () => {
        const err = Object.assign(new Error('x'), { alreadyToasted: true });
        expect(shouldReportUnhandledRejection(err)).toBe(false);
    });

    test('reports other errors and non-errors', () => {
        expect(shouldReportUnhandledRejection(new Error('rpc write failed'))).toBe(true);
        expect(shouldReportUnhandledRejection('API request blocked while logged out: x')).toBe(true);
        expect(shouldReportUnhandledRejection(undefined)).toBe(true);
    });
});
