/**
 * The desktop client's own answers on the link (`client-desktop/shims/link-actions.ts`):
 * a protocol mismatch and an ended session.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    toast: { error: vi.fn() },
    checkForForkUpdate: vi.fn(async () => {}),
    gameStore: { isGameRunning: false }
}));
vi.mock('../../../vrcx-patched/src/stores/game.js', () => ({ useGameStore: () => mocks.gameStore }));
vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('../../../vrcx-patched/src/stores/vrcxUpdater.js', () => ({
    useVRCXUpdaterStore: () => ({
        appVersion: 'VRCX 20261114.10.0',
        forkUpdateStatus: 'installing',
        checkForForkUpdate: mocks.checkForForkUpdate
    })
}));

const { buildDesktopLinkActions, onDesktopProtocolMismatch, onDesktopSessionEnded } =
    await import('../../../client-desktop/shims/link-actions.ts');

afterEach(() => {
    vi.clearAllMocks();
    delete (window as any).vrcxDesktopAgent;
});

describe('desktop link actions', () => {
    it('updates an app older than the server', async () => {
        await onDesktopProtocolMismatch({ client: 'older', serverVersion: '20261114.11' });
        expect(mocks.checkForForkUpdate).toHaveBeenCalledWith({ force: true });
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    it('tells the user an app newer than the server must be matched by hand, and keeps saying it', async () => {
        await onDesktopProtocolMismatch({ client: 'newer', serverVersion: '20261114.9' });
        expect(mocks.checkForForkUpdate).not.toHaveBeenCalled();
        const [text, options] = mocks.toast.error.mock.calls[0] as unknown as [string, { duration: number }];
        expect(text).toContain('newer than the VRCX server (20261114.9)');
        expect(options.duration).toBe(Infinity);
    });

    it("answers whether the game runs from upstream's store", async () => {
        const actions = buildDesktopLinkActions({ standIn: {} as any });
        expect(await actions.isGameRunning()).toBe(false);
        mocks.gameStore.isGameRunning = true;
        expect(await actions.isGameRunning()).toBe(true);
    });

    it('returns to the sign-in page for this server when the session ends', async () => {
        const logoutServer = vi.fn(async () => ({ ok: true }));
        (window as any).vrcxDesktopAgent = {
            getServerStatus: async () => ({ url: 'https://vrcx.example' }),
            logoutServer
        };
        await onDesktopSessionEnded();
        expect(logoutServer).toHaveBeenCalledWith('https://vrcx.example');
    });
});
