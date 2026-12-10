/**
 * `client-web/shims/config-sync.ts` (fork-only, shared by the web and desktop
 * clients): applying a setting another client changed. Lives under `src/`
 * because the root vitest config only collects tests from there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ info: vi.fn() }));
const configRepository = vi.hoisted(() => ({ applyRemote: vi.fn() }));
vi.mock('vue-sonner', () => ({ toast }));
vi.mock('../../services/config.js', () => ({ default: configRepository }));

import { handleConfigFrame, registerLiveSetting } from '../../../../client-web/shims/config-sync.ts';

beforeEach(() => {
    vi.useFakeTimers();
    toast.info.mockClear();
    configRepository.applyRemote.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('handleConfigFrame', () => {
    it('refreshes the config cache and asks for a reload for a setting that restyles the page', async () => {
        handleConfigFrame({ key: 'VRCX_ThemeMode', method: 'setString', value: 'dark', version: 2 });
        expect(configRepository.applyRemote).toHaveBeenCalledWith('VRCX_ThemeMode', false, true, 'dark', 2);
        await vi.advanceTimersByTimeAsync(500);
        expect(toast.info).toHaveBeenCalledTimes(1);
        const [, options] = toast.info.mock.calls[0];
        expect(options.duration).toBe(Infinity);
        expect(options.action.label).toBe('Reload');
    });

    it('shows one toast for a burst of changes', async () => {
        for (const key of ['VRCX_ThemeMode', 'VRCX_fontFamily', 'VRCX_appLanguage']) {
            handleConfigFrame({ key, method: 'setString', value: 'x' });
        }
        await vi.advanceTimersByTimeAsync(500);
        expect(toast.info).toHaveBeenCalledTimes(1);
    });

    it('treats a removal and an omitted value as "forget the cached value"', () => {
        handleConfigFrame({ key: 'k', method: 'remove' });
        expect(configRepository.applyRemote).toHaveBeenLastCalledWith('k', true, false, undefined, undefined);
        handleConfigFrame({ key: 'big', method: 'setString' });
        expect(configRepository.applyRemote).toHaveBeenLastCalledWith('big', false, false, undefined, undefined);
    });

    it('does nothing more for a message no newer than the version the cache holds', () => {
        configRepository.applyRemote.mockReturnValueOnce(false);
        handleConfigFrame({ key: 'VRCX_old', method: 'setString', value: 'x', version: 1 });
        vi.advanceTimersByTime(500);
        expect(toast.info).not.toHaveBeenCalled();
    });

    it('updates the cache silently for a key that is not a setting', () => {
        handleConfigFrame({ key: 'isGameNoVR', method: 'setBool', value: true, version: 3 });
        handleConfigFrame({ key: 'VRCX_friendNumber_usr_a', method: 'setInt', value: 4, version: 5 });
        vi.advanceTimersByTime(500);
        expect(configRepository.applyRemote).toHaveBeenCalledTimes(2);
        expect(toast.info).not.toHaveBeenCalled();
    });

    it('ignores malformed frames', () => {
        handleConfigFrame({ method: 'setBool' });
        handleConfigFrame(null);
        vi.advanceTimersByTime(500);
        expect(configRepository.applyRemote).not.toHaveBeenCalled();
        expect(toast.info).not.toHaveBeenCalled();
    });
});

describe('registerLiveSetting', () => {
    it('applies a handled setting in place, with no reload prompt', () => {
        const apply = vi.fn();
        const off = registerLiveSetting('VRCX_live', apply);
        handleConfigFrame({ key: 'VRCX_live', method: 'setString', value: 'dark' });
        vi.advanceTimersByTime(500);
        expect(apply).toHaveBeenCalledWith('VRCX_live', 'dark', false);
        expect(toast.info).not.toHaveBeenCalled();
        off();
    });

    it('falls back to the table when a handler declines or throws', async () => {
        const off = registerLiveSetting(/^VRCX_ThemeMode/, () => false);
        handleConfigFrame({ key: 'VRCX_ThemeMode', method: 'setString', value: 'x' });
        await vi.advanceTimersByTimeAsync(500);
        expect(toast.info).toHaveBeenCalledTimes(1);
        off();
        const off2 = registerLiveSetting('VRCX_fontFamily', () => {
            throw new Error('nope');
        });
        handleConfigFrame({ key: 'VRCX_fontFamily', method: 'setString', value: 'x' });
        await vi.advanceTimersByTimeAsync(500);
        expect(toast.info).toHaveBeenCalledTimes(2);
        off2();
    });

    it('stops applying once unregistered', () => {
        const apply = vi.fn();
        registerLiveSetting('VRCX_once', apply)();
        handleConfigFrame({ key: 'VRCX_once', method: 'setString', value: 'x' });
        expect(apply).not.toHaveBeenCalled();
    });
});
