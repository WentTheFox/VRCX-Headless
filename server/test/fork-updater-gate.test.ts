/**
 * The pre-window fork updater must honour `--no-updater` and the `.no-updater`
 * file, even with a default server configured.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);

require.cache[require.resolve('electron')] = {
    id: 'electron',
    filename: 'electron',
    loaded: true,
    exports: {
        app: { getVersion: () => '1.0.0' },
        BrowserWindow: function BrowserWindow() {},
        ipcMain: { handle: () => {} }
    }
} as any;

const forkUpdaterModule = require('../../vrcx/src-electron/forkUpdater.js');

describe('fork updater opt-out', () => {
    let dir;
    let fetchJson;
    let forkUpdater;
    const argv = process.argv;

    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-updater-'));
        fetchJson = vi.fn(async () => ({ status: 200, body: { serverVersion: '2.0.0', release: null } }));
        forkUpdater = forkUpdaterModule.install({
            getAppImagePath: () => undefined,
            getVRCXPath: () => dir,
            rootDir: dir,
            interopApi: {},
            scheduleForceExitFallback: () => {},
            assertUpdateDownload: () => {},
            serverConnection: {
                loadServers: () => {},
                getDefaultServer: () => ({ url: 'http://127.0.0.1:1' }),
                fetchJson
            }
        });
    });

    afterEach(() => {
        process.argv = argv;
        rmSync(dir, { recursive: true, force: true });
    });

    it('checks the server when nothing opts out', async () => {
        await forkUpdater.checkAndInstallForkUpdate();
        expect(fetchJson).toHaveBeenCalled();
    });

    it('skips with --no-updater', async () => {
        process.argv = [...argv, '--no-updater'];
        expect(await forkUpdater.checkAndInstallForkUpdate()).toBe(false);
        expect(fetchJson).not.toHaveBeenCalled();
    });

    it('skips with a .no-updater file', async () => {
        writeFileSync(path.join(dir, '.no-updater'), '');
        expect(await forkUpdater.checkAndInstallForkUpdate()).toBe(false);
        expect(fetchJson).not.toHaveBeenCalled();
    });

    describe('with no server', () => {
        function installWithoutServer(storage: Record<string, string>) {
            return forkUpdaterModule.install({
                getAppImagePath: () => undefined,
                getVRCXPath: () => dir,
                rootDir: dir,
                interopApi: { getDotNetObject: () => ({ Get: (key) => storage[key] ?? '' }) },
                scheduleForceExitFallback: () => {},
                assertUpdateDownload: () => {},
                serverConnection: { loadServers: () => {}, getDefaultServer: () => null, fetchJson }
            });
        }

        it('looks on GitHub in local mode, not at a server', async () => {
            const fetchMock = vi.fn(async () => ({ ok: true, json: async () => [] }));
            vi.stubGlobal('fetch', fetchMock);
            try {
                expect(await installWithoutServer({}).checkAndInstallForkUpdate()).toBe(false);
            } finally {
                vi.unstubAllGlobals();
            }
            expect(fetchMock).toHaveBeenCalledOnce();
            expect((fetchMock.mock.calls[0] as any[])[0]).toContain('api.github.com');
            expect(fetchJson).not.toHaveBeenCalled();
        });

        it('stays out of it in headless mode with no default server', async () => {
            const fetchMock = vi.fn();
            vi.stubGlobal('fetch', fetchMock);
            try {
                await installWithoutServer({ VRCX_DesktopMode: 'headless' }).checkAndInstallForkUpdate();
            } finally {
                vi.unstubAllGlobals();
            }
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });
});
