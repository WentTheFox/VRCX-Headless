/**
 * Covers `update-release.js`'s `getUpdateInfo()` — the server-driven half
 * of the desktop client's own updater (distinct from `update-check.js`,
 * which tracks upstream VRCX sync freshness, not fork releases). Mocks
 * `node:https` the same way `update-check.test.ts` does, since both go
 * through the shared `github-api.js` helper.
 */
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:https', () => ({
    default: { get: vi.fn() }
}));

const configGet = vi.hoisted(() => vi.fn());
vi.mock('../../vrcx-patched/src/services/config.js', () => ({
    default: { getString: configGet }
}));

vi.mock('../src/globals.ts', () => ({
    readVersion: () => '2026.07.18',
    readForkVersion: () => '11.0',
    readForkMinorVersion: (forkVersion) => forkVersion.split('.')[0],
    buildServerVersion: (forkVersion, vrcxVersion) => `${vrcxVersion.replaceAll('.', '')}.${forkVersion}`
}));

import https from 'node:https';

import { log } from '../src/log.ts';
import { getUpdateInfo, parseRepoSlug, resolveRepo, warnIgnoredUpdateRepo } from '../src/update-release.ts';

/**
 * @param responses Keyed by request path
 */
function mockGithubResponses(responses: Record<string, any>) {
    (https.get as any).mockImplementation((url, _options, callback) => {
        const path = new URL(url).pathname + new URL(url).search;
        const matchKey = Object.keys(responses).find((key) => path.startsWith(key));
        const body = responses[matchKey];
        const res: any = new EventEmitter();
        res.statusCode = body === undefined ? 404 : 200;
        res.statusMessage = 'OK';
        callback(res);
        res.emit('data', JSON.stringify(body ?? { message: 'Not found' }));
        res.emit('end');
        const req = new EventEmitter();
        return req;
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.VRCX_UPDATE_REPO;
    delete process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO;
    configGet.mockResolvedValue('');
});

describe('getUpdateInfo', () => {
    it('returns the matching release when a tag exists for this server MINOR', async () => {
        mockGithubResponses({
            '/repos/WentTheFox/VRCX-Headless/releases': [
                {
                    tag_name: 'v20260718.11.0',
                    html_url: 'https://github.com/WentTheFox/VRCX-Headless/releases/tag/v20260718.11.0',
                    published_at: '2026-08-23T21:00:00Z',
                    assets: [
                        {
                            name: 'VRCX.Headless.Setup.20260718.11.0.win-x64.exe',
                            content_type: 'application/octet-stream',
                            size: 1234,
                            digest: 'sha256:abcdef',
                            state: 'uploaded',
                            browser_download_url:
                                'https://github.com/WentTheFox/VRCX-Headless/releases/download/v20260718.11.0/VRCX.Headless.Setup.20260718.11.0.win-x64.exe'
                        },
                        {
                            name: 'not-yet-uploaded.exe',
                            content_type: 'application/octet-stream',
                            size: 1,
                            state: 'starter',
                            browser_download_url: 'https://example.invalid/x'
                        }
                    ]
                }
            ]
        });

        const result = await getUpdateInfo({ force: true });

        expect(result.serverVersion).toBe('20260718.11.0');
        expect(result.release).not.toBeNull();
        expect(result.release.tag).toBe('v20260718.11.0');
        // only the uploaded asset should survive the filter
        expect(result.release.assets).toHaveLength(1);
        expect(result.release.assets[0]).toEqual({
            name: 'VRCX.Headless.Setup.20260718.11.0.win-x64.exe',
            contentType: 'application/octet-stream',
            size: 1234,
            digest: 'sha256:abcdef',
            downloadUrl:
                'https://github.com/WentTheFox/VRCX-Headless/releases/download/v20260718.11.0/VRCX.Headless.Setup.20260718.11.0.win-x64.exe'
        });
    });

    it("offers the newest PATCH under this server's MINOR even though the server itself is still on an older PATCH", async () => {
        // The running server reports 20260718.11.0 (mocked readForkVersion
        // above), but two client-only releases have shipped since without
        // anyone needing to redeploy the server — the client should be
        // offered the newest one, .2, not an exact match of .0.
        mockGithubResponses({
            '/repos/WentTheFox/VRCX-Headless/releases': [
                {
                    tag_name: 'v20260718.11.2',
                    html_url: 'https://example.invalid/2',
                    published_at: '2026-08-25T00:00:00Z',
                    assets: []
                },
                {
                    tag_name: 'v20260718.11.1',
                    html_url: 'https://example.invalid/1',
                    published_at: '2026-08-24T00:00:00Z',
                    assets: []
                },
                {
                    tag_name: 'v20260718.11.0',
                    html_url: 'https://example.invalid/0',
                    published_at: '2026-08-23T00:00:00Z',
                    assets: []
                },
                {
                    // a different MINOR (server change) must never be picked
                    tag_name: 'v20260718.12.0',
                    html_url: 'https://example.invalid/12',
                    published_at: '2026-08-26T00:00:00Z',
                    assets: []
                }
            ]
        });

        const result = await getUpdateInfo({ force: true });

        expect(result.serverVersion).toBe('20260718.11.0');
        expect(result.release.tag).toBe('v20260718.11.2');
    });

    it('reports no release when nothing has been published yet for this MINOR', async () => {
        mockGithubResponses({
            '/repos/WentTheFox/VRCX-Headless/releases': []
        });

        const result = await getUpdateInfo({ force: true });

        expect(result.serverVersion).toBe('20260718.11.0');
        expect(result.release).toBeNull();
    });

    it('caches the result and does not re-fetch within the TTL', async () => {
        mockGithubResponses({
            '/repos/WentTheFox/VRCX-Headless/releases': [
                {
                    tag_name: 'v20260718.11.0',
                    html_url: 'https://example.invalid',
                    published_at: '2026-08-23T21:00:00Z',
                    assets: []
                }
            ]
        });

        await getUpdateInfo({ force: true });
        await getUpdateInfo();

        expect(https.get).toHaveBeenCalledTimes(1);
    });
});

describe('repo selection', () => {
    it('parses URLs and owner/name, rejects junk', () => {
        expect(parseRepoSlug('https://github.com/a/b')).toBe('a/b');
        expect(parseRepoSlug('github.com/a/b.git')).toBe('a/b');
        expect(parseRepoSlug('a/b')).toBe('a/b');
        expect(parseRepoSlug('https://evil.example/a/b')).toBeNull();
        expect(parseRepoSlug('a/../b')).toBeNull();
        expect(parseRepoSlug('nope')).toBeNull();
    });

    it('ignores a stored repository unless the operator allows clients to choose', async () => {
        configGet.mockResolvedValue('me/my-fork');
        expect(await resolveRepo()).toEqual({ repo: 'WentTheFox/VRCX-Headless', locked: true });
        expect(configGet).not.toHaveBeenCalled();
        mockGithubResponses({ '/repos/WentTheFox/VRCX-Headless/releases': [] });
        const info = await getUpdateInfo({ force: true });
        expect(info).toMatchObject({ repo: 'WentTheFox/VRCX-Headless', repoLocked: true });
        for (const [url] of (https.get as any).mock.calls) {
            expect(new URL(url).pathname).toMatch(/^\/repos\/WentTheFox\/VRCX-Headless\//);
        }
    });

    it('uses the stored repository, unlocked, with VRCX_ALLOW_CLIENT_UPDATE_REPO=1', async () => {
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        configGet.mockResolvedValue('me/my-fork');
        expect(await resolveRepo()).toEqual({ repo: 'me/my-fork', locked: false });
    });

    it('falls back to this fork, unlocked, when clients may choose but none has', async () => {
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        expect(await resolveRepo()).toEqual({ repo: 'WentTheFox/VRCX-Headless', locked: false });
    });

    it('lets VRCX_UPDATE_REPO override the config value and lock it', async () => {
        configGet.mockResolvedValue('me/my-fork');
        process.env.VRCX_UPDATE_REPO = 'https://github.com/forced/repo';
        expect(await resolveRepo()).toEqual({ repo: 'forced/repo', locked: true });
        mockGithubResponses({ '/repos/forced/repo/releases': [] });
        const info = await getUpdateInfo({ force: true });
        expect(info).toMatchObject({ repo: 'forced/repo', repoLocked: true });
    });

    it('errors on an invalid VRCX_UPDATE_REPO instead of falling back', async () => {
        process.env.VRCX_UPDATE_REPO = 'not a repo';
        await expect(resolveRepo()).rejects.toThrow(/VRCX_UPDATE_REPO/);
        await expect(getUpdateInfo({ force: true })).rejects.toThrow(/VRCX_UPDATE_REPO/);
    });

    it('errors on an invalid saved repo instead of falling back', async () => {
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        configGet.mockResolvedValue('garbage');
        await expect(resolveRepo()).rejects.toThrow(/Saved update repository/);
    });
});

describe('warnIgnoredUpdateRepo', () => {
    it('warns once, naming the stored value, when nothing allows it', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        await warnIgnoredUpdateRepo({ getString: async () => 'me/my-fork' });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][1]).toMatchObject({
            stored: 'me/my-fork',
            adopt: 'set VRCX_UPDATE_REPO=me/my-fork'
        });
        expect(JSON.stringify(warn.mock.calls[0][1])).toContain('VRCX_ALLOW_CLIENT_UPDATE_REPO=1');
        warn.mockRestore();
    });

    it('stays quiet with nothing stored, or when clients may choose', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        await warnIgnoredUpdateRepo({ getString: async () => '' });
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        await warnIgnoredUpdateRepo({ getString: async () => 'me/my-fork' });
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });
});
