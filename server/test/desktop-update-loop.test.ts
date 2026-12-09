/**
 * `client-desktop/shims/update-loop.ts`: the desktop's headless-mode loop
 * that polls only this machine's game, SteamVR and log state.
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    runUpdateIsGameRunningFlow: vi.fn(),
    addGameLogEvent: vi.fn(),
    vrInit: vi.fn(),
    installCurrentInstanceSync: vi.fn(),
    watchState: { isLoggedIn: true }
}));
vi.mock('../../vrcx/src/coordinators/gameCoordinator.js', () => ({
    runUpdateIsGameRunningFlow: mocks.runUpdateIsGameRunningFlow
}));
vi.mock('../../vrcx/src/coordinators/gameLogCoordinator.js', () => ({ addGameLogEvent: mocks.addGameLogEvent }));
vi.mock('../../vrcx/src/stores/vr.js', () => ({ useVrStore: () => ({ vrInit: mocks.vrInit }) }));
vi.mock('../../client-web/shims/current-instance-sync.ts', () => ({
    installCurrentInstanceSync: mocks.installCurrentInstanceSync
}));
vi.mock('../../vrcx/src/services/watchState.js', () => ({ watchState: mocks.watchState }));

const { useUpdateLoopStore } = await import('../../client-desktop/shims/update-loop.ts');

describe('desktop update loop', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        vi.stubGlobal('LogWatcher', { GetLogLines: vi.fn().mockResolvedValue([['line']]) });
        vi.stubGlobal('AppApi', {
            IsGameRunning: vi.fn().mockResolvedValue(true),
            IsSteamVRRunning: vi.fn().mockResolvedValue(false)
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('polls once at start and again every second, and starts only once', async () => {
        const store = useUpdateLoopStore();
        store.updateLoop();
        store.updateLoop();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.installCurrentInstanceSync).toHaveBeenCalledTimes(1);
        expect(mocks.runUpdateIsGameRunningFlow).toHaveBeenCalledTimes(1);
        expect(mocks.runUpdateIsGameRunningFlow).toHaveBeenCalledWith(true, false);
        expect(mocks.addGameLogEvent).toHaveBeenCalledWith(['line']);

        await vi.advanceTimersByTimeAsync(1000);
        expect(mocks.runUpdateIsGameRunningFlow).toHaveBeenCalledTimes(2);
        expect(mocks.vrInit).toHaveBeenCalledTimes(2);
    });
});
