/**
 * Where the pre-window updater looks for a release when there is no server
 * (`src-electron/localUpdateSource.js`).
 */
import { createRequire } from 'node:module';

import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { fetchLocalUpdateInfo, pickLatestRelease } = require('../../vrcx/src-electron/localUpdateSource.js');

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
