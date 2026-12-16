/**
 * The headless desktop agent's core: starts the device channel (the native
 * LogWatcher -> device reader -> outbox -> sender) without Electron, and runs
 * the reader's once-a-second tick for as long as the agent lives.
 *
 * Both ends are injected so tests can run against a model of the server and
 * a fake native LogWatcher; `main.mts` supplies the real .NET objects and
 * the active server session.
 */
import { createRequire } from 'node:module';

import {
    startDeviceChannel,
    type DeviceChannel,
    type NativeLogWatcher,
    type GameStateSource
} from '../device/reader.ts';
import type { IdentityStorage } from '../device/identity.ts';
import type { ActiveServer, SessionStorage } from './session.ts';

const require = createRequire(import.meta.url);
const { createDesktopDeviceAgent } = require('../../overlay/src-electron/desktopDeviceAgent.js');

export type AgentStorage = SessionStorage & IdentityStorage;

export type DesktopAgentOptions = {
    server: ActiveServer;
    storage: AgentStorage;
    native: NativeLogWatcher;
    game: GameStateSource;
    /** Injectable for tests and the packaged/agent-specific data folder. */
    dataPath?: () => string;
    fetch?: typeof fetch;
    platform?: () => NodeJS.Platform;
    hostname?: () => string;
    tickIntervalMs?: number;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    log?: (message: string, detail?: unknown) => void;
};

export type DesktopAgent = {
    channel: DeviceChannel;
    /** One reader tick now: samples game state and drains live log lines. */
    tick(): Promise<void>;
    stop(): Promise<void>;
};

export async function startDesktopAgent(options: DesktopAgentOptions): Promise<DesktopAgent> {
    const log = options.log ?? ((message, detail) => console.log(message, detail ?? ''));
    let reachable: boolean | null = null;
    const deviceAgent = createDesktopDeviceAgent({
        getServer: () => options.server,
        setReachable(next: boolean) {
            if (reachable !== null && reachable !== next) {
                log(next ? 'Server reachable again' : 'Server unreachable');
            }
            reachable = next;
        },
        fetch: options.fetch,
        platform: options.platform,
        hostname: options.hostname,
        dataPath: options.dataPath
    });
    const channel = await startDeviceChannel({
        agent: deviceAgent,
        native: options.native,
        game: options.game,
        storage: options.storage,
        log,
        now: options.now,
        sleep: options.sleep
    });

    const intervalMs = options.tickIntervalMs ?? 1000;
    let timer: NodeJS.Timeout | null = null;
    let inFlight: Promise<void> | null = null;

    function tick(): Promise<void> {
        if (inFlight !== null) {
            return inFlight;
        }
        inFlight = (async () => {
            try {
                await channel.reader.tick();
            } catch (err) {
                log('Device tick failed', err);
            } finally {
                inFlight = null;
            }
        })();
        return inFlight;
    }

    function startTimer() {
        if (timer) {
            return;
        }
        timer = setInterval(() => {
            void tick();
        }, intervalMs);
        void tick();
    }

    async function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (inFlight !== null) {
            await inFlight;
        }
        await channel.sender.stop();
    }

    startTimer();
    return { channel, tick, stop };
}
