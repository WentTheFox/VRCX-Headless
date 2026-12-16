/**
 * Entry point of the headless desktop agent: loads the in-process .NET stack,
 * serves the desktop renderer and setup page through the loopback bridge,
 * refreshes the stored server session and runs the game-log device channel
 * without Electron.
 *
 * Run with `pnpm run agent` after building the .NET side and the desktop
 * renderer (`client-desktop/README.md`).
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

import { startDesktopAgent, type DesktopAgent } from './agent.ts';
import { startAgentBridge } from './bridge.ts';
import { createBridgeBackend } from './bridge-backend.ts';
import { customCaCertPath, needsCustomCaRelaunch, relaunchWithCustomCa } from './customCa.ts';
import { defaultAppPath, loadNativeRuntime, readAppVersion } from './native.ts';
import { AgentServerSession } from './server-session.ts';
import { startStateHost } from './state-host-process.ts';
import { readControlRecord, removeControlRecord, requestExistingAgent, writeControlRecord } from './control.ts';

const require = createRequire(import.meta.url);
const { vrcxDataPath } = require('../../overlay/src-electron/deviceOutbox.js');

function log(message: string, detail?: unknown) {
    if (detail === undefined) {
        console.log(`[agent] ${message}`);
    } else if (detail instanceof Error) {
        console.error(`[agent] ${message}: ${detail.message}`);
    } else {
        console.log(`[agent] ${message}`, detail);
    }
}

function openExternal(url: string) {
    try {
        const command =
            process.platform === 'win32'
                ? ['cmd', ['/c', 'start', '', url]]
                : process.platform === 'darwin'
                  ? ['open', [url]]
                  : ['xdg-open', [url]];
        const child = spawn(command[0] as string, command[1] as string[], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
    } catch (err) {
        log('Could not open the browser', err);
    }
}

const dataPath = () => vrcxDataPath();

function argumentValue(args: string[], name: string): string | undefined {
    const prefix = `--${name}=`;
    return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<number> {
    const args = process.argv.slice(1);
    const caPath = customCaCertPath(dataPath());
    if (needsCustomCaRelaunch(caPath)) {
        return relaunchWithCustomCa(caPath);
    }

    const appPath = defaultAppPath();
    let native;
    try {
        native = loadNativeRuntime({ appPath });
    } catch (err) {
        log('Failed to load the .NET backend', err);
        return 1;
    }

    const noOpen = args.includes('--no-open');
    const session = new AgentServerSession({
        storage: native.storage,
        appVersion: readAppVersion(appPath),
        openUrl: openExternal,
        log
    });
    const connection = await session.connectDefaultServer();
    if (connection.ok) {
        log(`Connected to ${connection.server.url}`);
    } else {
        log(`${connection.error} Serving the server setup page instead.`);
    }

    let deviceAgent: DesktopAgent | null = null;
    let startingDevice: Promise<void> | null = null;
    let stateHost: ReturnType<typeof startStateHost> | null = null;
    const stateHostEnabled = !args.includes('--no-state-host') && process.env.VRCX_AGENT_STATE_HOST !== '0';
    let bridge: Awaited<ReturnType<typeof startAgentBridge>> | null = null;
    function ensureStateHost() {
        if (!stateHostEnabled || !session.connected || stateHost || !bridge) {
            return;
        }
        stateHost = startStateHost({ origin: bridge.origin, token: bridge.token, log });
    }
    async function stopStateHost() {
        const previous = stateHost;
        stateHost = null;
        if (previous) {
            try {
                await previous.stop();
            } catch (err) {
                log('State host did not stop cleanly', err);
            }
        }
    }
    async function ensureDeviceChannel() {
        if (!session.connected || deviceAgent || startingDevice !== null) {
            return;
        }
        startingDevice = (async () => {
            try {
                deviceAgent = await startDesktopAgent({
                    server: session.active,
                    storage: native.storage,
                    native: native.LogWatcher,
                    game: native.AppApi,
                    dataPath,
                    log
                });
                log(`Device channel running; outbox folder: ${path.join(dataPath(), 'device-outbox')}`);
                ensureStateHost();
            } catch (err) {
                log('Failed to start the device channel', err);
            } finally {
                startingDevice = null;
            }
        })();
        await startingDevice;
    }
    await ensureDeviceChannel();
    session.onEvent((event) => {
        if (event.name === 'serverRestartRequested' || event.name === 'serverStatusChanged') {
            void (async () => {
                if (event.name === 'serverRestartRequested' || !session.connected) {
                    await stopStateHost();
                    const previous = deviceAgent;
                    deviceAgent = null;
                    if (previous) {
                        try {
                            await previous.stop();
                        } catch (err) {
                            log('Old device channel did not stop cleanly', err);
                        }
                    }
                }
                if (session.connected) {
                    await ensureDeviceChannel();
                    ensureStateHost();
                }
            })();
        }
    });

    const vrcxRoot = path.join(appPath, 'vrcx');
    const staticRoot = argumentValue(args, 'static-root') ?? path.join(vrcxRoot, 'build', 'html');
    const setupRoot = path.join(vrcxRoot, 'client-desktop');
    const bridgeBackend = createBridgeBackend({
        session,
        native,
        storage: native.storage,
        dataPath: dataPath(),
        caPath,
        getReader: () => deviceAgent?.channel.reader,
        onSessionConnected: () => {
            void ensureDeviceChannel();
        },
        onRestart: () => {
            // systemd (or the Windows service wrapper) restarts the process; a foreground run
            // relaunches itself detached so the browser reconnects after a CA import or switch.
            if (!process.env.INVOCATION_ID) {
                try {
                    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
                        detached: true,
                        stdio: 'ignore',
                        env: process.env
                    });
                    child.on('error', () => {});
                    child.unref();
                } catch (err) {
                    log('Could not schedule the agent relaunch', err);
                }
            }
            void shutdown('restart');
        },
        log
    });
    const launchCommandArg = args.find((arg) => arg.startsWith('vrcx://'));
    const existing = await requestExistingAgent(dataPath(), {
        command: launchCommandArg ? launchCommandArg.replace(/^vrcx:\/\//, '') : undefined
    });
    if (existing) {
        log(`Using the running agent at ${existing.origin}`);
        const url = session.connected ? existing.appUrl : existing.setupUrl;
        log(`UI: ${url}`);
        if (!noOpen) {
            openExternal(url);
        }
        session.stop();
        return 0;
    }
    const requestedPort = Number(argumentValue(args, 'port') ?? process.env.VRCX_AGENT_PORT ?? 38450);
    try {
        bridge = await startAgentBridge({
            backend: bridgeBackend,
            staticRoot,
            setupRoot,
            vrcxRoot,
            port: Number.isInteger(requestedPort) && requestedPort >= 0 ? requestedPort : 38450,
            log
        });
    } catch (err: any) {
        if (err?.code === 'EADDRINUSE' && argumentValue(args, 'port') === undefined) {
            bridge = await startAgentBridge({
                backend: bridgeBackend,
                staticRoot,
                setupRoot,
                vrcxRoot,
                port: 0,
                log
            });
        } else {
            throw err;
        }
    }
    writeControlRecord(dataPath(), {
        pid: process.pid,
        port: bridge.port,
        token: bridge.token,
        updatedAt: Date.now()
    });
    log(`UI: ${session.connected ? bridge.appUrl : bridge.setupUrl}`);
    if (!noOpen) {
        openExternal(session.connected ? bridge.appUrl : bridge.setupUrl);
    }
    ensureStateHost();
    const launchCommand = args.find((arg) => arg.startsWith('vrcx://'));
    if (launchCommand) {
        bridgeBackend.emit('launch-command', launchCommand.replace(/^vrcx:\/\//, ''));
    }

    let stopping = false;
    let resolveShutdown: ((code: number) => void) | null = null;
    const shutdown = async (reason: string) => {
        if (stopping) {
            return;
        }
        stopping = true;
        log(`Stopping (${reason})`);
        await stopStateHost();
        try {
            await bridge?.close();
        } catch (err) {
            log('Bridge did not stop cleanly', err);
        }
        try {
            await deviceAgent?.stop();
        } catch (err) {
            log('Device channel did not stop cleanly', err);
        }
        removeControlRecord(dataPath(), process.pid);
        session.stop();
        try {
            native.LogWatcher.Exit?.();
            native.Discord.Exit?.();
            native.storage.Save?.();
        } catch (err) {
            log('Native shutdown failed', err);
        }
        resolveShutdown?.(0);
    };

    return new Promise<number>((resolve) => {
        resolveShutdown = resolve;
        process.once('SIGINT', () => void shutdown('SIGINT'));
        process.once('SIGTERM', () => void shutdown('SIGTERM'));
    });
}

process.exitCode = await main();
