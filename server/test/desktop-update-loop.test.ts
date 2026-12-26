/**
 * `client-desktop/shims/update-loop.ts`: the desktop's headless-mode loop
 * that polls only this machine's game, SteamVR and log state, drives Discord
 * presence, and takes the VRChat settings backup on a device that can.
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    runUpdateIsGameRunningFlow: vi.fn(),
    addGameLogEvent: vi.fn(),
    vrInit: vi.fn(),
    installCurrentInstanceSync: vi.fn(),
    watchState: { isLoggedIn: true },
    discord: { discordActive: false, updateDiscord: vi.fn() },
    tryAutoBackupVrcRegistry: vi.fn(),
    channel: null as null | { reader: { tick: () => Promise<unknown>; holdsSeat: () => boolean } }
}));
vi.mock('../../client-desktop/device/reader.ts', () => ({
    currentDeviceChannel: () => (mocks.channel ? Promise.resolve(mocks.channel) : null)
}));
vi.mock('../../vrcx-patched/src/coordinators/gameCoordinator.js', () => ({
    runUpdateIsGameRunningFlow: mocks.runUpdateIsGameRunningFlow
}));
vi.mock('../../vrcx-patched/src/coordinators/gameLogCoordinator.js', () => ({
    addGameLogEvent: mocks.addGameLogEvent
}));
vi.mock('../../vrcx-patched/src/stores/vr.js', () => ({ useVrStore: () => ({ vrInit: mocks.vrInit }) }));
vi.mock('../../client-web/shims/current-instance-sync.ts', () => ({
    installCurrentInstanceSync: mocks.installCurrentInstanceSync
}));
vi.mock('../../vrcx-patched/src/services/watchState.js', () => ({ watchState: mocks.watchState }));
vi.mock('../../vrcx-patched/src/stores/settings/discordPresence.js', () => ({
    useDiscordPresenceSettingsStore: () => mocks.discord
}));
vi.mock('../../vrcx-patched/src/stores/vrcx.js', () => ({
    useVrcxStore: () => ({ tryAutoBackupVrcRegistry: mocks.tryAutoBackupVrcRegistry })
}));

const { useUpdateLoopStore } = await import('../../client-desktop/shims/update-loop.ts');
const { LAST_GAME_RUNNING_KEY, createGameRunningRecorder, maybeAutoBackup } =
    await import('../../client-desktop/device/backup-gate.ts');

function fakeStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return {
        data,
        Get: vi.fn(async (key: string) => data.get(key) ?? ''),
        Set: vi.fn(async (key: string, value: string) => {
            data.set(key, value);
        })
    };
}

describe('desktop update loop', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        vi.stubGlobal('LogWatcher', { GetLogLines: vi.fn().mockResolvedValue([['line']]) });
        vi.stubGlobal('AppApi', {
            IsGameRunning: vi.fn().mockResolvedValue(true),
            IsSteamVRRunning: vi.fn().mockResolvedValue(false),
            HasVRChatRegistryFolder: vi.fn().mockResolvedValue(true)
        });
        vi.stubGlobal('VRCXStorage', fakeStorage());
        mocks.discord.discordActive = false;
        mocks.channel = null;
        mocks.watchState.isLoggedIn = true;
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

    // Upstream's loop updates Discord presence every third one-second tick; a count after exactly three and
    // six seconds fails for any other period.
    it('updates Discord every three ticks while it is active, once more when it is turned off, then never', async () => {
        mocks.discord.discordActive = true;
        const store = useUpdateLoopStore();
        store.updateLoop();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.discord.updateDiscord).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.discord.updateDiscord).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(mocks.discord.updateDiscord).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(3000);
        expect(mocks.discord.updateDiscord).toHaveBeenCalledTimes(3);

        // Turned off on another device: one more update, whose disabled branch takes the presence down.
        mocks.discord.discordActive = false;
        await vi.advanceTimersByTimeAsync(9000);
        expect(mocks.discord.updateDiscord).toHaveBeenCalledTimes(4);
    });

    it('records recent play and tries the backup once an hour', async () => {
        const store = useUpdateLoopStore();
        store.updateLoop();
        await vi.advanceTimersByTimeAsync(0);
        expect(Number(globalThis.VRCXStorage.data.get(LAST_GAME_RUNNING_KEY))).toBeGreaterThan(0);
        expect(mocks.tryAutoBackupVrcRegistry).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(3600 * 1000);
        expect(mocks.tryAutoBackupVrcRegistry).toHaveBeenCalledTimes(1);
    });

    describe('with the device reader', () => {
        const tick = vi.fn(async () => ({ gameRunning: true, steamVRRunning: true }));

        beforeEach(() => {
            tick.mockResolvedValue({ gameRunning: true, steamVRRunning: true });
            mocks.channel = { reader: { tick, holdsSeat: () => true } };
        });

        it('drains the reader every tick, but hands upstream its lines and game state only while signed in', async () => {
            mocks.watchState.isLoggedIn = false;
            const store = useUpdateLoopStore();
            store.updateLoop();
            await vi.advanceTimersByTimeAsync(0);
            expect(tick).toHaveBeenCalledTimes(1);
            expect(globalThis.LogWatcher.GetLogLines).not.toHaveBeenCalled();
            expect(mocks.runUpdateIsGameRunningFlow).not.toHaveBeenCalled();

            mocks.watchState.isLoggedIn = true;
            await vi.advanceTimersByTimeAsync(1000);
            expect(tick).toHaveBeenCalledTimes(2);
            expect(mocks.addGameLogEvent).toHaveBeenCalledWith(['line']);
            // The game state is the reader's, not a second native call.
            expect(mocks.runUpdateIsGameRunningFlow).toHaveBeenCalledWith(true, true);
            expect(globalThis.AppApi.IsGameRunning).not.toHaveBeenCalled();
        });

        it('takes the backup on a device holding the seat, without recent play', async () => {
            tick.mockResolvedValue({ gameRunning: false, steamVRRunning: false });
            const store = useUpdateLoopStore();
            store.updateLoop();
            await vi.advanceTimersByTimeAsync(3600 * 1000);
            expect(mocks.tryAutoBackupVrcRegistry).toHaveBeenCalledTimes(1);
        });
    });
});

describe('settings backup gate', () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const store = { tryAutoBackupVrcRegistry: vi.fn() };

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function stub(hasFolder: boolean, lastRunningAt?: number) {
        vi.stubGlobal('AppApi', { HasVRChatRegistryFolder: vi.fn().mockResolvedValue(hasFolder) });
        vi.stubGlobal(
            'VRCXStorage',
            fakeStorage(lastRunningAt === undefined ? {} : { [LAST_GAME_RUNNING_KEY]: String(lastRunningAt) })
        );
    }

    it('refuses without the registry folder', async () => {
        stub(false, now - 1000);
        await expect(maybeAutoBackup(store, now)).resolves.toBe(false);
        expect(store.tryAutoBackupVrcRegistry).not.toHaveBeenCalled();
    });

    it('refuses without play on this device in the last 24 hours', async () => {
        stub(true);
        await expect(maybeAutoBackup(store, now)).resolves.toBe(false);
        stub(true, now - 25 * 60 * 60 * 1000);
        await expect(maybeAutoBackup(store, now)).resolves.toBe(false);
        expect(store.tryAutoBackupVrcRegistry).not.toHaveBeenCalled();
    });

    it('backs up with the folder while holding the seat, played recently or not', async () => {
        stub(true);
        await expect(maybeAutoBackup(store, now, true)).resolves.toBe(true);
        stub(false);
        await expect(maybeAutoBackup(store, now, true)).resolves.toBe(false);
        expect(store.tryAutoBackupVrcRegistry).toHaveBeenCalledOnce();
    });

    it('backs up with the folder and recent play', async () => {
        stub(true, now - 23 * 60 * 60 * 1000);
        await expect(maybeAutoBackup(store, now)).resolves.toBe(true);
        expect(store.tryAutoBackupVrcRegistry).toHaveBeenCalledOnce();
    });

    // VRCX.json is rewritten on every change, so the second-by-second loop records recent play at most once a
    // minute; each recorder (one per update loop) keeps its own throttle.
    it('records the game running at most once a minute, and never while it is not', async () => {
        stub(true);
        const record = createGameRunningRecorder();
        await record.note(false, now);
        await record.note(true, now);
        await record.note(true, now + 30_000);
        await record.note(true, now + 61_000);
        expect(globalThis.VRCXStorage.Set).toHaveBeenCalledTimes(2);
        expect(globalThis.VRCXStorage.data.get(LAST_GAME_RUNNING_KEY)).toBe(String(now + 61_000));
    });
});
