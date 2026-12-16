/**
 * The imported custom CA certificate for a self-signed server, for the
 * headless agent. As in Electron's `customCaCert.js`, Node reads
 * `NODE_EXTRA_CA_CERTS` only at process start, so when the certificate is
 * present and this process did not start with it, the agent re-runs itself
 * once with the variable set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type SpawnOptions } from 'node:child_process';

export function customCaCertPath(dataPath: string): string {
    return path.join(dataPath, 'custom-ca.pem');
}

export function needsCustomCaRelaunch(
    caPath: string,
    env: NodeJS.ProcessEnv = process.env,
    exists: (file: string) => boolean = fs.existsSync
): boolean {
    return exists(caPath) && env.NODE_EXTRA_CA_CERTS !== caPath;
}

export type RelaunchOptions = {
    execPath?: string;
    execArgv?: string[];
    argv?: string[];
    env?: NodeJS.ProcessEnv;
    spawnImpl?: (
        command: string,
        args: readonly string[],
        options: SpawnOptions
    ) => {
        on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
        on(event: 'error', listener: (err: Error) => void): unknown;
    };
};

/**
 * Starts this process again with `NODE_EXTRA_CA_CERTS` set, and answers the
 * child's exit code once it ends.
 */
export function relaunchWithCustomCa(caPath: string, options: RelaunchOptions = {}): Promise<number> {
    const execPath = options.execPath ?? process.execPath;
    const args = [...(options.execArgv ?? process.execArgv), ...(options.argv ?? process.argv.slice(1))];
    const env = { ...(options.env ?? process.env), NODE_EXTRA_CA_CERTS: caPath };
    const spawnImpl = options.spawnImpl ?? spawn;
    return new Promise((resolve) => {
        const child = spawnImpl(execPath, args, { env, stdio: 'inherit' });
        child.on('error', () => resolve(1));
        child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
}
