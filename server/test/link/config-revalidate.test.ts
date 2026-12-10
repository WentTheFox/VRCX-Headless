/**
 * After a gap in the sync channel, the client takes the settings snapshot
 * again (`revalidateConfigCache`) and applies each key that changed, as a
 * `config` message would: a setting live, or with a reload prompt when its
 * effect needs one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    toast: { info: vi.fn() },
    repository: { refreshSnapshot: vi.fn() },
    apply: vi.fn(),
    rpcCall: vi.fn()
}));
vi.mock('../../../client-web/shims/rpc-client.ts', () => ({ rpcCall: mocks.rpcCall }));
vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('../../../vrcx/src/services/config.js', () => ({ default: mocks.repository }));
vi.mock('../../../client-web/shims/settings-live.ts', () => ({ settingsLive: { apply: mocks.apply } }));

const { registerLiveSetting, revalidateConfigCache } = await import('../../../client-web/shims/config-sync.ts');
const { ClientConfigRepository } = await import('../../../client-web/shims/config.ts');

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.apply.mockResolvedValue('applied');
});

afterEach(() => {
    vi.useRealTimers();
});

describe('revalidateConfigCache', () => {
    it('applies each changed setting, and asks for a reload where its effect needs one', async () => {
        mocks.repository.refreshSnapshot.mockResolvedValue([
            { key: 'vrcx_hidenicknames', removed: false, value: 'true' },
            { key: 'vrcx_thememode', removed: false, value: 'dark' }
        ]);
        mocks.apply.mockImplementation(async (key) => (key === 'vrcx_thememode' ? 'reload' : 'applied'));
        expect(await revalidateConfigCache()).toEqual(['vrcx_hidenicknames', 'vrcx_thememode']);
        expect(mocks.apply).toHaveBeenCalledWith('vrcx_hidenicknames', false, 'true');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).toHaveBeenCalledTimes(1);
    });

    it('hands a removed setting, and one only the server holds, to the apply as a message would', async () => {
        mocks.repository.refreshSnapshot.mockResolvedValue([
            { key: 'vrcx_hidenicknames', removed: true },
            { key: 'vrcx_sidebarsortmethods', removed: false }
        ]);
        await revalidateConfigCache();
        expect(mocks.apply).toHaveBeenCalledWith('vrcx_hidenicknames', true, undefined);
        expect(mocks.apply).toHaveBeenCalledWith('vrcx_sidebarsortmethods', false, undefined);
    });

    it('applies nothing for keys that are not settings', async () => {
        mocks.repository.refreshSnapshot.mockResolvedValue([
            { key: 'isgamenovr', removed: false, value: 'true' },
            { key: 'vrcx_friendnumber_usr_a', removed: false, value: '4' }
        ]);
        expect(await revalidateConfigCache()).toEqual(['isgamenovr', 'vrcx_friendnumber_usr_a']);
        expect(mocks.apply).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).not.toHaveBeenCalled();
    });

    it('gives a registered live setting the parsed object, under the key as the server stores it', async () => {
        const handler = vi.fn();
        const unregister = registerLiveSetting('VRCX_currentInstanceSnapshot', handler);
        mocks.repository.refreshSnapshot.mockResolvedValue([
            { key: 'vrcx_currentinstancesnapshot', removed: false, value: '{"location":"wrld_a"}' }
        ]);
        await revalidateConfigCache();
        expect(handler).toHaveBeenCalledWith('vrcx_currentinstancesnapshot', { location: 'wrld_a' }, false);
        unregister();
    });

    it('re-applies nothing after a failed first snapshot when a resync finds the values read meanwhile', async () => {
        const repository = new ClientConfigRepository();
        mocks.repository.refreshSnapshot.mockImplementation(() => repository.refreshSnapshot());
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.rpcCall.mockImplementation(async (_target, method) => {
            if (method === 'snapshot') {
                throw new Error('offline');
            }
            return { value: 'dark', version: 3 };
        });
        expect(await repository.getString('VRCX_ThemeMode', 'system')).toBe('dark');
        mocks.rpcCall.mockImplementation(async () => ({ keys: { vrcx_thememode: { value: 'dark', version: 3 } } }));
        expect(await revalidateConfigCache()).toEqual([]);
        expect(mocks.apply).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mocks.toast.info).not.toHaveBeenCalled();
        // At a newer version the value did change, and is applied.
        mocks.rpcCall.mockImplementation(async () => ({ keys: { vrcx_thememode: { value: 'light', version: 4 } } }));
        expect(await revalidateConfigCache()).toEqual(['vrcx_thememode']);
        warn.mockRestore();
    });

    it('matches a registered pattern without letter case', async () => {
        const handler = vi.fn();
        const unregister = registerLiveSetting(/^VRCX_ThemeMode$/, handler);
        mocks.repository.refreshSnapshot.mockResolvedValue([{ key: 'vrcx_thememode', removed: false, value: 'dark' }]);
        await revalidateConfigCache();
        expect(handler).toHaveBeenCalledWith('vrcx_thememode', 'dark', false);
        unregister();
    });

    it('fails when the snapshot cannot be taken, so the resync tries again', async () => {
        mocks.repository.refreshSnapshot.mockRejectedValue(new Error('offline'));
        await expect(revalidateConfigCache()).rejects.toThrow('offline');
    });
});
