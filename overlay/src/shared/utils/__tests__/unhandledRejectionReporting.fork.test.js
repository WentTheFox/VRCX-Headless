import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    toast: { error: vi.fn() },
    shouldReport: vi.fn(() => true)
}));

vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('../unhandledRejection.js', () => ({ shouldReportUnhandledRejection: mocks.shouldReport }));

const { installUnhandledRejectionReporting } = await import('../unhandledRejectionReporting.js');

function reject(reason) {
    const event = new Event('unhandledrejection');
    event.reason = reason;
    window.dispatchEvent(event);
}

describe('installUnhandledRejectionReporting', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installUnhandledRejectionReporting();

    it('toasts a rejection nothing handled', () => {
        reject(new Error('write failed'));
        expect(mocks.toast.error).toHaveBeenCalledWith('Something went wrong: write failed');
        reject('plain reason');
        expect(mocks.toast.error).toHaveBeenCalledWith('Something went wrong: plain reason');
    });

    it('skips rejections that were already toasted or hidden', () => {
        mocks.toast.error.mockClear();
        mocks.shouldReport.mockReturnValueOnce(false);
        reject(new Error('already shown'));
        expect(mocks.toast.error).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith('Unhandled rejection', expect.any(Error));
    });
});
