/**
 * After a gap in the sync channel, the client's cached settings are read
 * again (`revalidateConfigCache`), and a change asks for a reload as a
 * relayed change does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    toast: { info: vi.fn() },
    repository: {
        clearCache: vi.fn(),
        getString: vi.fn(),
        getBool: vi.fn()
    }
}));
vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('../../../vrcx/src/services/config.js', () => ({ default: mocks.repository }));

const { revalidateConfigCache } = await import('../../../client-web/shims/config-sync.ts');

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('revalidateConfigCache', () => {
    it('reads each cached setting again and asks for a reload when one changed', async () => {
        mocks.repository.clearCache.mockReturnValue([
            { method: 'getString', key: 'VRCX_desktopToast', defaultValue: '', value: 'same' },
            { method: 'getBool', key: 'VRCX_hideNicknames', defaultValue: false, value: false }
        ]);
        mocks.repository.getString.mockResolvedValue('same');
        mocks.repository.getBool.mockResolvedValue(true);
        expect(await revalidateConfigCache()).toEqual(['VRCX_hideNicknames']);
        expect(mocks.repository.getString).toHaveBeenCalledWith('VRCX_desktopToast', '');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).toHaveBeenCalledTimes(1);
    });

    it('asks for nothing when only keys that are not settings changed', async () => {
        mocks.repository.clearCache.mockReturnValue([
            { method: 'getBool', key: 'isGameNoVR', defaultValue: false, value: false },
            { method: 'getInt', key: 'VRCX_friendNumber_usr_a', defaultValue: 0, value: 3 }
        ]);
        mocks.repository.getBool.mockResolvedValue(true);
        Object.assign(mocks.repository, { getInt: vi.fn().mockResolvedValue(4) });
        expect(await revalidateConfigCache()).toEqual(['isGameNoVR', 'VRCX_friendNumber_usr_a']);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).not.toHaveBeenCalled();
    });

    it('asks for nothing when nothing changed', async () => {
        mocks.repository.clearCache.mockReturnValue([{ method: 'getString', key: 'a', defaultValue: '', value: 'x' }]);
        mocks.repository.getString.mockResolvedValue('x');
        expect(await revalidateConfigCache()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).not.toHaveBeenCalled();
    });
});
