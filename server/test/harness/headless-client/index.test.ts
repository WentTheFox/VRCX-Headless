import { spawn } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { waitUntilLoaded } from './index.ts';

/** A child with an IPC channel that runs until killed, never sending `ready`, unless told to. */
function child(script: string) {
    const proc = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
    return { proc, exited };
}

describe('waiting for the headless client to load', () => {
    it('kills a client that does not load in time, and rejects once it has exited', async () => {
        const { proc, exited } = child('setInterval(() => {}, 1000)');

        await expect(waitUntilLoaded(proc, exited, 300, () => 'logs')).rejects.toThrow(/did not load in 300 ms/);
        expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
    });

    it('resolves on the ready message', async () => {
        const { proc, exited } = child('process.send({ ready: true }); setInterval(() => {}, 1000)');

        await expect(waitUntilLoaded(proc, exited, 10_000, () => '')).resolves.toBeUndefined();
        proc.kill();
        await exited;
    });

    it('rejects when the client exits while loading', async () => {
        const { proc, exited } = child('process.exit(3)');

        await expect(waitUntilLoaded(proc, exited, 10_000, () => '')).rejects.toThrow(/exited \(3\) while loading/);
    });
});
