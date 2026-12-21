/**
 * Where the pre-window updater looks for a release when there is no server
 * (`src-electron/localUpdateSource.js`).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
    fetchLocalUpdateInfo,
    installLocalUpdateInfoHandler,
    pickLatestRelease
} = require('../../vrcx-patched/src-electron/localUpdateSource.js');

const asset = (name) => ({
    name,
    state: 'uploaded',
    content_type: 'application/octet-stream',
    size: 10,
    digest: 'sha256:ab',
    browser_download_url: `https://github.com/WentTheFox/VRCX-Headless/releases/download/x/${name}`
});

describe('pickLatestRelease', () => {
    it('takes the highest version across MINORs, comparing numbers rather than text', () => {
        const picked = pickLatestRelease([
            { tag_name: 'v20261114.9.12', assets: [] },
            { tag_name: 'v20261114.16.0', assets: [asset('a.exe')] },
            { tag_name: 'v20261114.16.10', assets: [asset('b.exe')] },
            { tag_name: 'v20261114.16.9', assets: [] }
        ]);
        expect(picked.tag).toBe('v20261114.16.10');
        expect(picked.assets).toEqual([
            {
                name: 'b.exe',
                contentType: 'application/octet-stream',
                size: 10,
                digest: 'sha256:ab',
                downloadUrl: 'https://github.com/WentTheFox/VRCX-Headless/releases/download/x/b.exe'
            }
        ]);
    });

    it('ignores drafts, prereleases, odd tags and assets that are not uploaded', () => {
        const picked = pickLatestRelease([
            { tag_name: 'v20261114.99.0', draft: true },
            { tag_name: 'v20261114.98.0', prerelease: true },
            { tag_name: 'nightly', assets: [] },
            { tag_name: 'v20261114.16.1', assets: [asset('ok.exe'), { ...asset('half.exe'), state: 'starter' }] }
        ]);
        expect(picked.tag).toBe('v20261114.16.1');
        expect(picked.assets.map((a) => a.name)).toEqual(['ok.exe']);
    });

    it('returns null when nothing qualifies', () => {
        expect(pickLatestRelease([])).toBeNull();
        expect(pickLatestRelease(null)).toBeNull();
    });
});

describe('fetchLocalUpdateInfo', () => {
    it('asks GitHub for this build repository and returns the update-info shape', async () => {
        const fetch = vi.fn(async () => ({ ok: true, json: async () => [{ tag_name: 'v1.2.3', assets: [] }] }));
        const info = await fetchLocalUpdateInfo({ fetch });
        expect((fetch.mock.calls[0] as any[])[0]).toContain(
            'https://api.github.com/repos/WentTheFox/VRCX-Headless/releases'
        );
        expect(info.release.tag).toBe('v1.2.3');
    });

    it('throws on an HTTP error so the updater logs it and carries on', async () => {
        const fetch = vi.fn(async () => ({ ok: false, status: 403 }));
        await expect(fetchLocalUpdateInfo({ fetch })).rejects.toThrow('403');
    });
});

describe('installLocalUpdateInfoHandler', () => {
    it("answers the preload's local update channel with what the server's update RPC returns", async () => {
        const handlers = new Map<string, () => Promise<any>>();
        const fetch = vi.fn(async () => ({ ok: true, json: async () => [{ tag_name: 'v1.2.3', assets: [] }] }));
        installLocalUpdateInfoHandler({ handle: (channel, listener) => handlers.set(channel, listener) }, { fetch });

        const info = await handlers.get('vrcx-local-update-info')();
        expect(info).toEqual({
            serverVersion: 'local',
            release: { tag: 'v1.2.3', htmlUrl: undefined, publishedAt: undefined, assets: [] },
            repo: 'WentTheFox/VRCX-Headless',
            repoLocked: true
        });
    });

    it('is the channel the preload invokes', () => {
        const preload = readFileSync(new URL('../../vrcx-patched/src-electron/preload.js', import.meta.url), 'utf8');
        expect(preload).toContain("getLocalUpdateInfo: () => ipcRenderer.invoke('vrcx-local-update-info')");
    });

    it('is registered when the main process installs the fork updater', () => {
        const handle = vi.fn();
        require.cache[require.resolve('electron')] = {
            id: 'electron',
            filename: 'electron',
            loaded: true,
            exports: { app: {}, BrowserWindow: function BrowserWindow() {}, ipcMain: { handle } }
        } as any;
        const forkUpdaterPath = require.resolve('../../vrcx-patched/src-electron/forkUpdater.js');
        try {
            delete require.cache[forkUpdaterPath];
            require(forkUpdaterPath).install({});
            expect(handle).toHaveBeenCalledWith('vrcx-local-update-info', expect.any(Function));
        } finally {
            // Both: forkUpdater.js was built against the stub app.
            delete require.cache[require.resolve('electron')];
            delete require.cache[forkUpdaterPath];
        }
    });
});
