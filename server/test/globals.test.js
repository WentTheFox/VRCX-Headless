/**
 * `server/src/globals.js`'s agent-aware `AppApi`/`LogWatcher`/`Discord`/
 * `AssetBundleManager` polyfills (phase 5) — with no desktop agent
 * connected these must behave exactly like phase 2b's original no-op
 * `AppApi` (a DB/API-only deployment shouldn't change at all), and with one
 * connected, calls must forward through `desktopAgent.call`.
 */
import net from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopAgent } from '../src/agent.js';
import {
    CONNECT_ATTEMPT_TIMEOUT_MS,
    installAppApiPolyfill,
    installAssetBundleManagerPolyfill,
    installConnectAttemptTimeout,
    installDiscordPolyfill,
    installHistoryPolyfill,
    installLogWatcherPolyfill,
    installNarrowWindowPolyfill,
    installUnhandledRejectionReporting
} from '../src/globals.js';

describe('agent-aware globals', () => {
    afterEach(() => {
        delete globalThis.AppApi;
        delete globalThis.LogWatcher;
        delete globalThis.Discord;
        delete globalThis.AssetBundleManager;
        vi.restoreAllMocks();
    });

    it('no-ops without throwing when no agent is connected', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(false);
        installLogWatcherPolyfill();
        await expect(
            globalThis.LogWatcher.GetLogLines()
        ).resolves.toBeUndefined();
    });

    it('forwards to the agent when one is connected', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi
            .spyOn(desktopAgent, 'call')
            .mockResolvedValue(['line one', 'line two']);
        installLogWatcherPolyfill();

        const result = await globalThis.LogWatcher.GetLogLines();

        expect(call).toHaveBeenCalledWith('LogWatcher', 'GetLogLines', []);
        expect(result).toEqual(['line one', 'line two']);
    });

    it('forwards Discord calls with their arguments intact', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(true);
        installDiscordPolyfill();

        const result = await globalThis.Discord.SetActive(true);

        expect(call).toHaveBeenCalledWith('Discord', 'SetActive', [true]);
        expect(result).toBe(true);
    });

    it('forwards AssetBundleManager calls', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(1024);
        installAssetBundleManagerPolyfill();

        const result = await globalThis.AssetBundleManager.GetCacheSize();

        expect(call).toHaveBeenCalledWith(
            'AssetBundleManager',
            'GetCacheSize',
            []
        );
        expect(result).toBe(1024);
    });

    it('AppApi forwards as the concrete AppApiElectron class, not the abstract AppApi base', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi
            .spyOn(desktopAgent, 'call')
            .mockResolvedValue(undefined);
        installAppApiPolyfill();

        await globalThis.AppApi.CheckGameRunning();

        expect(call).toHaveBeenCalledWith(
            'AppApiElectron',
            'CheckGameRunning',
            []
        );
    });

    it('AppApi.GetVersion stays a real override, never forwarded', async () => {
        globalThis.VERSION = '2026.99.99-test';
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call');
        installAppApiPolyfill();

        const result = await globalThis.AppApi.GetVersion();

        expect(result).toBe('2026.99.99-test');
        expect(call).not.toHaveBeenCalled();
    });

    it('replays only listed state setters to a newly attached agent', async () => {
        desktopAgent.removeAllListeners('attach');
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(undefined);
        installDiscordPolyfill();
        installAppApiPolyfill();

        await globalThis.Discord.SetActive(true);
        await globalThis.AppApi.GetLaunchCommand();
        await globalThis.AppApi.ExecuteVrOverlayFunction('alert', '{}');
        call.mockClear();
        desktopAgent.emit('attach');

        expect(call.mock.calls).toEqual([['Discord', 'SetActive', [true]]]);
        desktopAgent.removeAllListeners('attach');
    });

    it('propagates a rejected agent call rather than swallowing it', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        vi.spyOn(desktopAgent, 'call').mockRejectedValue(
            new Error('native call exploded')
        );
        installLogWatcherPolyfill();

        await expect(globalThis.LogWatcher.Get()).rejects.toThrow(
            'native call exploded'
        );
    });
});

describe('installNarrowWindowPolyfill', () => {
    it('gives the server an inert window.electron for the outputs its stores reach', () => {
        const savedWindow = globalThis.window;
        delete globalThis.window;
        try {
            installNarrowWindowPolyfill();
            const electron = globalThis.window.electron;
            expect(() => electron.desktopNotification('name', 'message', '', false)).not.toThrow();
            expect(() => electron.flashWindow()).not.toThrow();
            // Not a catch-all: bridge feature checks must still see a non-desktop.
            expect(electron.getTempAutoAccept).toBeUndefined();
        } finally {
            globalThis.window = savedWindow;
        }
    });
});

describe('installHistoryPolyfill', () => {
    afterEach(() => {
        delete globalThis.history;
    });

    it('provides the state property vue-router reads in finalizeNavigation', () => {
        installHistoryPolyfill();

        expect(globalThis.history.state).toBeNull();
        expect(() => globalThis.history.pushState()).not.toThrow();
        expect(() => globalThis.history.replaceState()).not.toThrow();
        expect(() => globalThis.history.go()).not.toThrow();
    });

    it('does not override an existing history global', () => {
        globalThis.history = { state: 'real' };

        installHistoryPolyfill();

        expect(globalThis.history.state).toBe('real');
    });
});

describe('installConnectAttemptTimeout', () => {
    let original;

    beforeEach(() => {
        original = net.getDefaultAutoSelectFamilyAttemptTimeout();
    });

    afterEach(() => {
        net.setDefaultAutoSelectFamilyAttemptTimeout(original);
    });

    it("raises Node's 250 ms per-address connection cap", () => {
        net.setDefaultAutoSelectFamilyAttemptTimeout(250);

        installConnectAttemptTimeout();

        expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(
            CONNECT_ATTEMPT_TIMEOUT_MS
        );
    });

    it('keeps a higher value the operator set', () => {
        net.setDefaultAutoSelectFamilyAttemptTimeout(
            CONNECT_ATTEMPT_TIMEOUT_MS * 2
        );

        installConnectAttemptTimeout();

        expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(
            CONNECT_ATTEMPT_TIMEOUT_MS * 2
        );
    });
});

describe('installUnhandledRejectionReporting', () => {
    let baselineListeners;

    beforeEach(() => {
        baselineListeners = process.listeners('unhandledRejection');
    });

    afterEach(() => {
        for (const listener of process.listeners('unhandledRejection')) {
            if (!baselineListeners.includes(listener)) {
                process.removeListener('unhandledRejection', listener);
            }
        }
    });

    it('registers a listener so an unhandled rejection does not crash the process', () => {
        const before = process.listenerCount('unhandledRejection');

        installUnhandledRejectionReporting();

        expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
    });

    it('logs rather than rethrowing when a rejection is emitted', () => {
        installUnhandledRejectionReporting();

        expect(() => {
            process.emit(
                'unhandledRejection',
                new Error('simulated'),
                Promise.reject().catch(() => {})
            );
        }).not.toThrow();
    });
});
