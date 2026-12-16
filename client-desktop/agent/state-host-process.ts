/**
 * Starts and stops the no-tab state host child process alongside the agent.
 * The child runs upstream's store graph in Node with its own alias hook and
 * talks to the agent only through the loopback bridge, so the agent remains
 * the only process that loads `.NET` and holds the server bearer token.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export type StateHostProcess = {
    child: ChildProcess | null;
    /** Resolves when the child has exited, or right away if it was not started. */
    stop(): Promise<void>;
};

export type StateHostOptions = {
    origin: string;
    token: string;
    enabled?: boolean;
    log?: (message: string, detail?: unknown) => void;
    /** Overrides for tests/packaging; defaults to this checkout's files. */
    entryPath?: string;
    preloadPath?: string;
    cwd?: string;
};

export function startStateHost(options: StateHostOptions): StateHostProcess {
    const log = options.log ?? (() => {});
    if (options.enabled === false) {
        return {
            child: null,
            async stop() {}
        };
    }
    const stateHostDir = path.resolve(import.meta.dirname, '..', 'state-host');
    const entryPath = options.entryPath ?? path.join(stateHostDir, 'main.mts');
    const preloadPath = options.preloadPath ?? path.join(stateHostDir, 'register.mts');
    const child = spawn(
        process.execPath,
        [
            '--disable-warning=ExperimentalWarning',
            '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
            '--import',
            preloadPath,
            entryPath
        ],
        {
            cwd: options.cwd ?? path.resolve(import.meta.dirname, '..', '..'),
            env: {
                ...process.env,
                VRCX_AGENT_BRIDGE_ORIGIN: options.origin,
                VRCX_AGENT_BRIDGE_TOKEN: options.token
            },
            stdio: ['pipe', 'inherit', 'inherit']
        }
    );
    child.on('error', (err) => log('State host failed to start', err));
    child.on('exit', (code, signal) => {
        if (code !== 0 && code !== null && signal === null) {
            log(`State host exited with code ${code}`);
        }
    });
    return {
        child,
        stop() {
            if (child.exitCode !== null || child.signalCode !== null) {
                return Promise.resolve();
            }
            return new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    child.kill('SIGKILL');
                }, 3000);
                timer.unref?.();
                child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
                child.kill('SIGTERM');
            });
        }
    };
}
