/**
 * The server never relaunches the game or writes the crash-relaunch row
 * itself: its stand-in for `AppApi.VrcClosedGracefully` answers that the game
 * closed cleanly, so upstream's crash check ends at once. Only a desktop can
 * tell a crash, and it sends the row as a line of its device channel.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// The stores the check reads, as plain objects: the server's real ones need its whole app around them.
const stores = vi.hoisted(() => ({
    write: null as any,
    launch: null as any,
    game: { isGameNoVR: true, isSteamVRRunning: true, state: { lastCrashedTime: null }, setLastCrashedTime() {} }
}));
vi.mock('../../../vrcx-patched/src/stores/settings/advanced.js', () => ({
    useAdvancedSettingsStore: () => ({ relaunchVRChatAfterCrash: true })
}));
vi.mock('../../../vrcx-patched/src/stores/location.js', () => ({
    useLocationStore: () => ({
        lastLocation: { location: 'wrld_00000000-0000-4000-8000-000000000001:12345~region(eu)' }
    })
}));
vi.mock('../../../vrcx-patched/src/stores/game.js', () => ({ useGameStore: () => stores.game }));
vi.mock('../../../vrcx-patched/src/stores/launch.js', () => ({
    useLaunchStore: () => ({ launchGame: stores.launch })
}));
vi.mock('../../../vrcx-patched/src/stores/notification/index.js', () => ({
    useNotificationStore: () => ({ queueGameLogNoty() {} })
}));
vi.mock('../../../vrcx-patched/src/stores/gameLog/index.js', () => ({ useGameLogStore: () => ({ addGameLog() {} }) }));
vi.mock('../../../vrcx-patched/src/services/database/index.js', () => ({
    database: { addGamelogEventToDatabase: (...args: unknown[]) => stores.write(...args) }
}));

const { runCheckIfGameCrashedFlow } = await import('../../../vrcx-patched/src/coordinators/gameCoordinator.js');

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function runCheck() {
    vi.useFakeTimers();
    stores.write = vi.fn(async () => undefined);
    stores.launch = vi.fn(async () => {});
    stores.game.state.lastCrashedTime = null;
    runCheckIfGameCrashedFlow();
    await vi.runAllTimersAsync();
}

describe("upstream's crash check on the server", () => {
    it('writes no row and launches nothing, with relaunching on and the game left in a real instance', async () => {
        // The server's own `AppApi` stand-in answers.
        await runCheck();
        expect(stores.write).not.toHaveBeenCalled();
        expect(stores.launch).not.toHaveBeenCalled();
    });

    it('would write and relaunch if the answer were a crash, as on a desktop', async () => {
        vi.stubGlobal('AppApi', {
            VrcClosedGracefully: async () => false,
            FocusWindow() {},
            GetVRChatLaunchArguments: async () => ''
        });
        await runCheck();
        expect(stores.write).toHaveBeenCalledTimes(1);
        expect(stores.launch).toHaveBeenCalledTimes(1);
    });
});
