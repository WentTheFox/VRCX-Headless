/**
 * The state host wrapper: disabled mode, child spawning with the bridge
 * environment, exit logging and graceful/forced shutdown.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startStateHost } from '../../../client-desktop/agent/state-host-process.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

function tempScripts() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-state-host-proc-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const entryPath = path.join(root, 'entry.mjs');
    const preloadPath = path.join(root, 'preload.mjs');
    fs.writeFileSync(preloadPath, '');
    return { root, entryPath, preloadPath };
}

describe('the state host child process', () => {
    it('does nothing when disabled', async () => {
        const host = startStateHost({ origin: 'http://127.0.0.1:1', token: 't', enabled: false });
        expect(host.child).toBeNull();
        await host.stop();
    });

    it('spawns the entry with the bridge origin/token in its environment and stops it on request', async () => {
        const { root, entryPath, preloadPath } = tempScripts();
        const seenPath = path.join(root, 'env.json');
        fs.writeFileSync(
            entryPath,
            `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({
    origin: process.env.VRCX_AGENT_BRIDGE_ORIGIN,
    token: process.env.VRCX_AGENT_BRIDGE_TOKEN,
    cwd: process.cwd()
}));
process.stdin.resume();
setTimeout(() => {}, 30_000);`
        );
        const logs: string[] = [];
        const host = startStateHost({
            origin: 'http://127.0.0.1:5555',
            token: 'bridge-token',
            entryPath,
            preloadPath,
            cwd: root,
            log: (message) => logs.push(message)
        });
        expect(host.child).not.toBeNull();
        cleanups.push(() => host.stop());

        await vi.waitFor(() => expect(fs.existsSync(seenPath)).toBe(true));
        expect(JSON.parse(fs.readFileSync(seenPath, 'utf8'))).toEqual({
            origin: 'http://127.0.0.1:5555',
            token: 'bridge-token',
            cwd: root
        });

        await host.stop();
        expect(host.child?.exitCode !== null || host.child?.signalCode !== null).toBe(true);
        // Stopping an already-exited process resolves immediately.
        await host.stop();
        expect(logs).toEqual([]);
    });

    it('logs a non-zero exit code', async () => {
        const { root, entryPath, preloadPath } = tempScripts();
        fs.writeFileSync(entryPath, 'process.exit(3);');
        const logs: string[] = [];
        const host = startStateHost({
            origin: 'http://127.0.0.1:1',
            token: 't',
            entryPath,
            preloadPath,
            cwd: root,
            log: (message) => logs.push(message)
        });
        cleanups.push(() => host.stop());
        await vi.waitFor(() => expect(host.child?.exitCode).toBe(3));
        expect(logs).toContain('State host exited with code 3');
    });
});
