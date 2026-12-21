import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

// src-electron/updateDownloadGuard.js is CommonJS, loaded by the Electron main process
const require = createRequire(import.meta.url);
const {
    DEFAULT_UPDATE_REPO,
    isTrustedServerConnection,
    updateAssetSuffix,
    compareVersions,
    assertUpdateDownloadAllowed
} = require('../../vrcx-patched/src-electron/updateDownloadGuard.js');

const OWN = 'https://github.com/WentTheFox/VRCX-Headless/releases/download';
const WIN_ASSET = `${OWN}/v20261114.14.0/VRCX_Headless_20261114.14.0_Setup_x64.win-x64.exe`;

function check(overrides?) {
    return assertUpdateDownloadAllowed({
        downloadUrl: WIN_ASSET,
        serverUrl: 'http://192.168.1.20:9000',
        installedVersion: '20261114.13.0',
        platform: 'win32',
        arch: 'x64',
        ...overrides
    });
}

describe('isTrustedServerConnection', () => {
    it.each([
        ['https://vrcx.example.lan', true],
        ['http://localhost:9000', true],
        ['http://127.0.0.1:9000', true],
        ['http://127.5.6.7', true],
        ['http://[::1]:9000', true],
        ['http://192.168.1.20:9000', false],
        ['http://vrcx.local:9000', false],
        ['http://localhost.attacker.example', false],
        ['http://127.0.0.1.nip.io', false],
        ['ftp://localhost', false],
        ['not a url', false],
        [null, false]
    ])('%s -> %s', (url, expected) => {
        expect(isTrustedServerConnection(url)).toBe(expected);
    });
});

describe('updateAssetSuffix', () => {
    it('matches the release asset names', () => {
        expect(updateAssetSuffix('win32', 'x64')).toBe('win-x64.exe');
        expect(updateAssetSuffix('linux', 'arm64')).toBe('arm64.AppImage');
        expect(updateAssetSuffix('darwin', 'arm64')).toBeNull();
    });
});

describe('assertUpdateDownloadAllowed', () => {
    it("allows this build's own newer release over plain HTTP", () => {
        expect(check()).toEqual({
            repo: 'WentTheFox/VRCX-Headless',
            tag: 'v20261114.14.0',
            fileName: 'VRCX_Headless_20261114.14.0_Setup_x64.win-x64.exe'
        });
    });

    it('allows a reinstall of the installed version', () => {
        expect(() => check({ installedVersion: '20261114.14.0' })).not.toThrow();
    });

    it('allows the Linux AppImage', () => {
        expect(() =>
            check({
                platform: 'linux',
                downloadUrl: `${OWN}/v20261114.14.0/VRCX-Headless_20261114.14.0_x64.AppImage`
            })
        ).not.toThrow();
    });

    it('refuses another repository over plain HTTP', () => {
        expect(() =>
            check({
                downloadUrl:
                    'https://github.com/someone/VRCX-Headless/releases/download/v20261114.14.0/VRCX_Setup_x64.win-x64.exe'
            })
        ).toThrow(/plain HTTP/);
    });

    it('allows a custom repository over https and loopback', () => {
        const downloadUrl =
            'https://github.com/someone/VRCX-Headless/releases/download/v20261114.14.0/VRCX_Setup_x64.win-x64.exe';
        expect(() => check({ downloadUrl, serverUrl: 'https://vrcx.example.lan' })).not.toThrow();
        expect(() => check({ downloadUrl, serverUrl: 'http://127.0.0.1:9000' })).not.toThrow();
    });

    it('matches the repository case-insensitively', () => {
        expect(() =>
            check({
                downloadUrl:
                    'https://github.com/wentthefox/vrcx-headless/releases/download/v20261114.14.0/x.win-x64.exe'
            })
        ).not.toThrow();
    });

    it.each([
        ['plain http download', 'http://github.com/WentTheFox/VRCX-Headless/releases/download/v1/x.win-x64.exe'],
        ['another host', 'https://example.com/WentTheFox/VRCX-Headless/releases/download/v1/x.win-x64.exe'],
        [
            'github lookalike host',
            'https://github.com.example.com/WentTheFox/VRCX-Headless/releases/download/v1/x.win-x64.exe'
        ],
        [
            'userinfo trick',
            'https://github.com@example.com/WentTheFox/VRCX-Headless/releases/download/v1/x.win-x64.exe'
        ],
        ['not a release download', 'https://github.com/WentTheFox/VRCX-Headless/archive/main.zip'],
        ['query string', `${WIN_ASSET}?x=1`],
        ['encoded slash', `${OWN}/v20261114.14.0/..%2F..%2Fsomeone%2Fx.win-x64.exe`],
        ['path traversal', `${OWN}/v20261114.14.0/../../../../someone/x/releases/download/v1/x.win-x64.exe`],
        ['not a string', 42],
        ['missing', undefined]
    ])('refuses a %s', (_label, downloadUrl) => {
        expect(() => check({ downloadUrl, serverUrl: 'https://vrcx.example.lan' })).toThrow(/Refusing/);
    });

    it("refuses another platform's asset", () => {
        expect(() => check({ downloadUrl: `${OWN}/v20261114.14.0/VRCX-Headless_20261114.14.0_x64.AppImage` })).toThrow(
            /asset for this platform/
        );
        expect(() =>
            check({ downloadUrl: `${OWN}/v20261114.14.0/VRCX_Headless_20261114.14.0_Setup_arm64.win-arm64.exe` })
        ).toThrow(/asset for this platform/);
        expect(() => check({ platform: 'darwin' })).toThrow(/asset for this platform/);
    });

    it('refuses an older release', () => {
        expect(() => check({ installedVersion: '20261114.15.0' })).toThrow(/older than the installed/);
        // Numeric, not string, comparison.
        expect(() => check({ installedVersion: '20261114.9.0' })).not.toThrow();
    });

    it('refuses a tag that is not a version', () => {
        expect(() => check({ downloadUrl: `${OWN}/latest/x.win-x64.exe` })).toThrow(/not a version/);
    });
});

describe('compareVersions', () => {
    it('compares each component as a number, not as text', () => {
        expect(compareVersions('20261114.10.0', '20261114.9.0')).toBeGreaterThan(0);
        expect(compareVersions('20261114.9.0', '20261114.10.0')).toBeLessThan(0);
        expect(compareVersions('20261114.9', '20261114.9.0')).toBe(0);
    });

    it("is the pre-window updater's comparison too", () => {
        const updater = readFileSync(
            new URL('../../vrcx-patched/src-electron/forkUpdater.js', import.meta.url),
            'utf8'
        );
        expect(updater).toContain('const compareForkVersions = compareVersions;');
    });
});

describe('DEFAULT_UPDATE_REPO', () => {
    it('matches the client link and the server default', () => {
        const link = readFileSync(new URL('../../vrcx-patched/src/shared/constants/link.js', import.meta.url), 'utf8');
        expect(link).toContain(`github: 'https://github.com/${DEFAULT_UPDATE_REPO}'`);
        const release = readFileSync(new URL('../src/update-release.ts', import.meta.url), 'utf8');
        expect(release).toContain(`const DEFAULT_FORK_REPO = '${DEFAULT_UPDATE_REPO}';`);
    });
});
