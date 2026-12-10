/**
 * `server/src/globals.ts`'s agent-aware `AppApi`/`LogWatcher`/`Discord`/
 * `AssetBundleManager` polyfills — with no desktop agent connected these
 * answer from the native answer table, and with one connected, calls must
 * forward through `desktopAgent.call`.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebSocketServer } from 'ws';

import { desktopAgent } from '../src/agent.ts';
import { ShutdownError } from '../src/db/gateway.ts';
import { callScope, currentLane } from '../src/db/scopes.ts';
import { log } from '../src/log.ts';
import { currentCaller, runAsRpcClient, SERVER_CALLER } from '../src/rpc-caller.ts';
import {
    CONNECT_ATTEMPT_TIMEOUT_MS,
    installAppApiPolyfill,
    installAssetBundleManagerPolyfill,
    installConnectAttemptTimeout,
    installDiscordPolyfill,
    installHistoryPolyfill,
    installLogWatcherPolyfill,
    installNarrowWindowPolyfill,
    installUnhandledRejectionReporting,
    observePipelineFrames,
    setUnlistedNativeMethod
} from '../src/globals.ts';

describe('agent-aware globals', () => {
    afterEach(() => {
        delete globalThis.AppApi;
        delete globalThis.LogWatcher;
        delete globalThis.Discord;
        delete globalThis.AssetBundleManager;
        // Each install adds one; drop them so they do not pile up across tests.
        desktopAgent.removeAllListeners('attach');
        vi.restoreAllMocks();
    });

    it('answers from the native answer table when no agent is connected', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(false);
        const call = vi.spyOn(desktopAgent, 'call');
        installLogWatcherPolyfill();
        installAppApiPolyfill();
        installDiscordPolyfill();

        await expect(globalThis.LogWatcher.GetLogLines()).resolves.toEqual([]);
        await expect(globalThis.AppApi.VrcClosedGracefully()).resolves.toBe(true);
        await expect(globalThis.AppApi.IsGameRunning()).resolves.toBe(false);
        await expect(globalThis.Discord.SetActive(true)).resolves.toBeUndefined();
        expect(call).not.toHaveBeenCalled();
    });

    it('forwards a listed method to an attached agent rather than answering from the table', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(false);
        installAppApiPolyfill();

        await expect(globalThis.AppApi.VrcClosedGracefully()).resolves.toBe(false);
        expect(call).toHaveBeenCalledWith('AppApiElectron', 'VrcClosedGracefully', []);
    });

    it('rejects a method missing from the answer table under the tests', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(false);
        installAppApiPolyfill();

        await expect(globalThis.AppApi.NotARealMethod()).rejects.toThrow(
            'native method not in the answer table: AppApi.NotARealMethod'
        );
    });

    it('logs a method missing from the answer table once in production, and answers undefined', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(false);
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        installAppApiPolyfill();
        setUnlistedNativeMethod('warn');
        try {
            await expect(globalThis.AppApi.NotARealMethod()).resolves.toBeUndefined();
            await expect(globalThis.AppApi.NotARealMethod()).resolves.toBeUndefined();
            expect(warn).toHaveBeenCalledOnce();
            expect(warn.mock.calls[0][0]).toContain('AppApi.NotARealMethod');
        } finally {
            setUnlistedNativeMethod('throw');
        }
    });

    it('forwards to the agent when one is connected', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(['line one', 'line two']);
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

        expect(call).toHaveBeenCalledWith('AssetBundleManager', 'GetCacheSize', []);
        expect(result).toBe(1024);
    });

    it('AppApi forwards as the concrete AppApiElectron class, not the abstract AppApi base', async () => {
        vi.spyOn(desktopAgent, 'isConnected').mockReturnValue(true);
        const call = vi.spyOn(desktopAgent, 'call').mockResolvedValue(undefined);
        installAppApiPolyfill();

        await globalThis.AppApi.CheckGameRunning();

        expect(call).toHaveBeenCalledWith('AppApiElectron', 'CheckGameRunning', []);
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
        vi.spyOn(desktopAgent, 'call').mockRejectedValue(new Error('native call exploded'));
        installLogWatcherPolyfill();

        await expect(globalThis.LogWatcher.Get()).rejects.toThrow('native call exploded');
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
        expect(() => (globalThis.history as any).pushState()).not.toThrow();
        expect(() => (globalThis.history as any).replaceState()).not.toThrow();
        expect(() => globalThis.history.go()).not.toThrow();
    });

    it('does not override an existing history global', () => {
        globalThis.history = { state: 'real' } as any;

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

        expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
    });

    it('keeps a higher value the operator set', () => {
        net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS * 2);

        installConnectAttemptTimeout();

        expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(CONNECT_ATTEMPT_TIMEOUT_MS * 2);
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

    it('logs nothing for a statement refused because the database is shutting down', () => {
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        installUnhandledRejectionReporting();
        const handled = Promise.reject(new ShutdownError()).catch(() => {});
        process.emit('unhandledRejection', new ShutdownError(), handled);
        expect(error).not.toHaveBeenCalled();
        process.emit('unhandledRejection', new Error('real'), handled);
        expect(error).toHaveBeenCalledWith('Unhandled rejection (server continuing)', expect.any(Error));
    });
});

describe('the pipeline socket runs its message handler in the interactive lane', () => {
    let server: WebSocketServer;
    let url: string;

    beforeEach(async () => {
        server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        await new Promise((resolve) => server.once('listening', resolve));
        url = `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
        server.on('connection', (socket) => socket.send('frame'));
    });

    afterEach(async () => {
        observePipelineFrames(null);
        await new Promise((resolve) => server.close(resolve));
    });

    it('delivers the frame to a handler assigned as onmessage, in the interactive lane', async () => {
        const timings = [];
        observePipelineFrames((timing) => timings.push(timing));
        const socket = new globalThis.WebSocket(url);
        const handler = vi.fn(function (event) {
            return { lane: currentLane(), scope: callScope.getStore(), data: event.data, self: this };
        });
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage, and the wrapper hooks that setter
        socket.onmessage = handler;
        expect(socket.onmessage).toBe(handler);
        await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
        const seen = handler.mock.results[0].value;
        expect(seen).toMatchObject({ lane: 'interactive', scope: undefined, data: 'frame' });
        expect(seen.self).toBe(socket);
        expect(timings).toHaveLength(1);
        expect(timings[0].startedAt).toBeGreaterThanOrEqual(timings[0].arrivedAt);
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the setter must also clear the handler
        socket.onmessage = null;
        expect(socket.onmessage).toBeNull();
        socket.close();
    });

    it("still matches how upstream's pipeline assigns its handler", () => {
        // The lane is applied through the onmessage setter only. If upstream
        // stops assigning `socket.onmessage`, frames silently lose the lane.
        const source = readFileSync(
            path.join(import.meta.dirname, '..', '..', 'vrcx', 'src', 'services', 'websocket.js'),
            'utf8'
        );
        expect(source).toMatch(/\bsocket\.onmessage\s*=/);
        expect(source).not.toMatch(/addEventListener\(\s*['"]message['"]/);
    });
});

// A client's RPC can fetch from the same host and port as the pipeline (a
// shared proxy, a custom endpoint, the test harness). undici then upgrades the
// idle keep-alive connection that request opened, and without the wrapper's
// dispatchEvent every frame, close and reconnect timer ran as that client:
// the server's own automatic requests and writes were recorded as the
// client's. Passing proves pipeline events run as the server even then.
describe("the pipeline socket runs as the server on a connection a client's request opened", () => {
    let server: http.Server;
    let wss: WebSocketServer;
    let origin: string;

    beforeEach(async () => {
        server = http.createServer((_request, response) => response.end('ok'));
        wss = new WebSocketServer({ server });
        wss.on('connection', (socket) => socket.send('frame'));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const client of wss.clients) {
            client.terminate();
        }
        await new Promise((resolve) => wss.close(resolve));
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    it('runs onmessage, listeners, onclose and timers they start as the server', async () => {
        await runAsRpcClient('phone', async () => {
            expect(currentCaller()).toBe('client:phone');
            await (await fetch(`http://${origin}/`)).text();
        });
        // Let the request's connection go back to undici's pool, idle, so the upgrade reuses it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const seen: Record<string, string> = {};
        const socket = new globalThis.WebSocket(`ws://${origin}/`);
        socket.addEventListener('message', () => {
            seen.listener = currentCaller();
        });
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage
        socket.onmessage = () => {
            seen.message = currentCaller();
            socket.close();
        };
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onclose
        socket.onclose = () => {
            seen.close = currentCaller();
            setTimeout(() => {
                seen.timer = currentCaller();
            }, 0);
        };
        await vi.waitFor(() => expect(seen.timer).toBeDefined());
        expect(seen).toEqual({
            listener: SERVER_CALLER,
            message: SERVER_CALLER,
            close: SERVER_CALLER,
            timer: SERVER_CALLER
        });
    });
});
