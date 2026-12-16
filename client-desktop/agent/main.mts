/**
 * Entry point of the headless desktop agent (Phase 1 of the lightweight
 * desktop plan): loads the in-process .NET stack, refreshes the stored
 * server session, and runs the device channel without Electron or a window.
 *
 * Run with `pnpm run agent` after building the .NET side
 * (`client-desktop/README.md`).
 */
import path from 'node:path';
import { createRequire } from 'node:module';

import { startDesktopAgent } from './agent.ts';
import { customCaCertPath, needsCustomCaRelaunch, relaunchWithCustomCa } from './customCa.ts';
import { defaultAppPath, loadNativeRuntime } from './native.ts';
import { connectDefaultServer } from './session.ts';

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

const dataPath = () => vrcxDataPath();

async function main(): Promise<number> {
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

    const connection = await connectDefaultServer(native.storage);
    if (!connection.ok) {
        log(connection.error);
        return 1;
    }
    log(`Connected to ${connection.server.url}`);

    let agent;
    try {
        agent = await startDesktopAgent({
            server: connection.server,
            storage: native.storage,
            native: native.LogWatcher,
            game: native.AppApi,
            dataPath,
            log
        });
    } catch (err) {
        log('Failed to start the device channel', err);
        return 1;
    }

    return new Promise<number>((resolve) => {
        let stopping = false;
        const shutdown = async (reason: string) => {
            if (stopping) {
                return;
            }
            stopping = true;
            log(`Stopping (${reason})`);
            try {
                await agent.stop();
            } catch (err) {
                log('Device channel did not stop cleanly', err);
            }
            try {
                native.LogWatcher.Exit?.();
                native.Discord.Exit?.();
                native.storage.Save?.();
            } catch (err) {
                log('Native shutdown failed', err);
            }
            resolve(0);
        };
        process.once('SIGINT', () => void shutdown('SIGINT'));
        process.once('SIGTERM', () => void shutdown('SIGTERM'));
        log(`Device agent running; log folder: ${path.join(dataPath(), 'device-outbox')}`);
    });
}

process.exitCode = await main();
