/**
 * `server/src/web-bundle.ts` and the web-client half of `http-server.js`: the
 * release-asset version gate, the digest check, the archive extraction rules
 * (the archive comes off the network, so every escape/oddity case matters),
 * and which directory a request resolves to once a bundle has been installed.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { resolveWebClientFile } from '../src/http-server.ts';
import {
    checkForWebBundleUpdate,
    extractTarGz,
    getWebClientRoots,
    parseForkTag,
    parseSha256Digest,
    readServedWebBundle,
    selectWebBundleAsset,
    shouldApplyWebBundle
} from '../src/web-bundle.ts';

let tempDirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-web-bundle-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
    delete process.env.VRCX_DATA_DIR;
});

/**
 * Writes one ustar header (checksum included).
 */
function tarHeader({
    name,
    size,
    type = '0',
    prefix = ''
}: {
    name: string;
    size: number;
    type?: string;
    prefix?: string;
}): Buffer {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write(type, 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    header.write(prefix, 345, 155, 'utf8');
    let checksum = 0;
    for (const byte of header) {
        checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    return header;
}

function makeTar(entries: { name: string; data?: string; type?: string; prefix?: string }[]): Buffer {
    const chunks = [];
    for (const entry of entries) {
        const data = Buffer.from(entry.data ?? '', 'utf8');
        chunks.push(tarHeader({ name: entry.name, size: data.length, type: entry.type, prefix: entry.prefix }));
        chunks.push(data);
        const padding = (512 - (data.length % 512)) % 512;
        if (padding > 0) {
            chunks.push(Buffer.alloc(padding));
        }
    }
    chunks.push(Buffer.alloc(1024));
    return Buffer.concat(chunks);
}

/**
 * @returns One PAX extended-header record
 */
function paxRecord(key: string, value: string): string {
    const body = ` ${key}=${value}\n`;
    let size = Buffer.byteLength(body) + 2;
    while (Buffer.byteLength(`${size}`) + Buffer.byteLength(body) !== size) {
        size = Buffer.byteLength(`${size}`) + Buffer.byteLength(body);
    }
    return `${size}${body}`;
}

/**
 * @returns Path to a written `.tar.gz`
 */
function writeArchive(tar: Buffer): string {
    const archivePath = path.join(tempDir(), 'bundle.tar.gz');
    writeFileSync(archivePath, gzipSync(tar));
    return archivePath;
}

function extract(tar: Buffer): { dir: string; files: string[] } {
    const dir = tempDir();
    const files = extractTarGz(writeArchive(tar), dir);
    return { dir, files };
}

describe('parseSha256Digest', () => {
    test('accepts a full sha256 digest', () => {
        const hex = 'a'.repeat(64);
        expect(parseSha256Digest(`sha256:${hex}`, 'bundle.tar.gz')).toBe(hex);
    });

    test.each([
        ['missing', undefined],
        ['empty', ''],
        ['wrong algorithm', `sha512:${'a'.repeat(64)}`],
        ['short hex', 'sha256:abc'],
        ['uppercase hex', `sha256:${'A'.repeat(64)}`],
        ['bare hex', 'a'.repeat(64)]
    ])('refuses a %s digest', (_label, digest) => {
        expect(() => parseSha256Digest(digest, 'bundle.tar.gz')).toThrow(/refusing to install it unverified/i);
    });
});

describe('parseForkTag / shouldApplyWebBundle', () => {
    test('parses fork tags with and without the v', () => {
        expect(parseForkTag('v20261114.10.1')).toEqual({ major: 20261114, minor: 10, patch: 1 });
        expect(parseForkTag('20261114.10.1')).toEqual({ major: 20261114, minor: 10, patch: 1 });
        expect(parseForkTag('v2026.11.14')).toBeNull();
        expect(parseForkTag(undefined)).toBeNull();
    });

    test('installs only a newer PATCH under the server\u2019s own MINOR', () => {
        const server = '20261114.10.0';
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, null, server)).toBe(true);
        expect(shouldApplyWebBundle({ tag: 'v20261114.11.1' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261115.10.1' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.9.9' }, null, server)).toBe(false);
    });

    // The image already serves the bundle built with the server. A server built from unreleased code keeps the
    // last release's version, and that release's bundle speaks an older wire: served in its place, it read every
    // setting as the server's `{value, version}` reply ("[object Object]" in Settings, a JSON.parse failure at
    // start). Passing proves a release no newer than the server is never installed.
    test("never installs the server's own release or an older one over the image's bundle", () => {
        const server = '20261114.10.2';
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.2' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.2' }, { tag: 'v20261114.9.4' }, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.3' }, null, server)).toBe(true);
    });

    test('never downgrades an installed bundle', () => {
        const server = '20261114.10.0';
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, { tag: 'v20261114.10.1' }, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, { tag: 'v20261114.10.2' }, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.3' }, { tag: 'v20261114.10.2' }, server)).toBe(true);
        // A bundle from before a MINOR redeploy is replaced even if its
        // PATCH number is higher (10.9 -> 11.x is a real server change).
        expect(shouldApplyWebBundle({ tag: 'v20261114.11.1' }, { tag: 'v20261114.10.9' }, '20261114.11.0')).toBe(true);
    });
});

describe('selectWebBundleAsset', () => {
    test('picks the bundle asset and ignores desktop installers', () => {
        const release = {
            tags: 'v20261114.10.1',
            assets: [
                { name: 'VRCX-Headless_20261114.10.1_x64.AppImage', downloadUrl: 'a' },
                { name: 'VRCX_Headless_20261114.10.1_Setup_x64.win-x64.exe', downloadUrl: 'b' },
                { name: 'VRCX-Headless-Web_20261114.10.1.tar.gz', downloadUrl: 'c' }
            ]
        };
        expect(selectWebBundleAsset(release)).toMatchObject({
            name: 'VRCX-Headless-Web_20261114.10.1.tar.gz',
            downloadUrl: 'c'
        });
    });

    test('returns null when the release has no bundle', () => {
        expect(selectWebBundleAsset({ assets: [] })).toBeNull();
        expect(selectWebBundleAsset({})).toBeNull();
        expect(selectWebBundleAsset(null)).toBeNull();
    });
});

describe('extractTarGz', () => {
    test('writes nested files, strips ./ and honours the ustar prefix', () => {
        const { dir, files } = extract(
            makeTar([
                { name: './', type: '5' },
                { name: './index.html', data: '<html></html>' },
                { name: 'app-abc12345.js', data: 'console.log(1)', prefix: 'assets' },
                { name: 'fonts/', type: '5' }
            ])
        );

        expect(files).toEqual(['index.html', 'assets/app-abc12345.js']);
        expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toBe('<html></html>');
        expect(readFileSync(path.join(dir, 'assets', 'app-abc12345.js'), 'utf8')).toBe('console.log(1)');
        expect(existsSync(path.join(dir, 'fonts'))).toBe(true);
    });

    test.each([
        ['parent traversal', '../evil.js'],
        ['nested traversal', 'assets/../../evil.js'],
        ['absolute path', '/etc/passwd'],
        ['windows drive', 'C:/evil.js'],
        ['backslash', 'assets\\evil.js']
    ])('refuses %s', (_label, name) => {
        expect(() => extract(makeTar([{ name, data: 'x' }]))).toThrow(/Refusing/);
    });

    test.each([
        ['symlink', '2'],
        ['hardlink', '1'],
        ['character device', '3']
    ])('refuses a %s entry', (_label, type) => {
        expect(() => extract(makeTar([{ name: 'link', type }]))).toThrow(/unsupported type/);
    });

    test('uses a preceding PAX path and size record', () => {
        const longName = `assets/${'a'.repeat(120)}.js`;
        const payload = 'pax';
        const { files } = extract(
            makeTar([
                {
                    name: 'PaxHeaders/x',
                    type: 'x',
                    data: paxRecord('path', longName) + paxRecord('size', String(payload.length))
                },
                { name: 'ignored.js', data: payload }
            ])
        );

        expect(files).toEqual([longName]);
    });

    test('uses a GNU long-name entry', () => {
        const longName = `assets/${'b'.repeat(120)}.js`;
        const { files } = extract(
            makeTar([
                { name: '././@LongLink', type: 'L', data: `${longName}\0` },
                { name: 'ignored.js', data: 'gnu' }
            ])
        );

        expect(files).toEqual([longName]);
    });

    test('refuses a truncated archive', () => {
        const tar = makeTar([{ name: 'index.html', data: 'x'.repeat(600) }]);
        expect(() => extract(tar.subarray(0, 800))).toThrow(/truncated/);
        // Cut exactly at an entry boundary: the end-of-archive marker is gone.
        expect(() => extract(tar.subarray(0, 512 + 1024))).toThrow(/truncated/);
    });
});

describe('resolveWebClientFile', () => {
    /**
     * @returns Current dir, then the previous dir
     */
    function roots(): string[] {
        const current = tempDir();
        const previous = tempDir();
        mkdirSync(path.join(current, 'assets'), { recursive: true });
        mkdirSync(path.join(previous, 'assets'), { recursive: true });
        writeFileSync(path.join(current, 'index.html'), 'new');
        writeFileSync(path.join(current, 'assets', 'app-abc12345.js'), 'new-chunk');
        writeFileSync(path.join(previous, 'assets', 'old-xyz98765.js'), 'old-chunk');
        return [current, previous];
    }

    test('serves a hashed chunk with an immutable cache header', () => {
        const dirs = roots();
        expect(resolveWebClientFile(dirs, '/assets/app-abc12345.js')).toEqual({
            filePath: path.join(dirs[0], 'assets', 'app-abc12345.js'),
            contentType: 'text/javascript;charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable'
        });
    });

    test('serves index.html without caching and falls back to it for a route', () => {
        const dirs = roots();
        for (const pathname of ['/', '/user/usr_1234']) {
            const resolved = resolveWebClientFile(dirs, pathname);
            expect(resolved?.filePath).toBe(path.join(dirs[0], 'index.html'));
            expect(resolved?.cacheControl).toBe('no-cache');
            expect(resolved?.contentType).toBe('text/html;charset=utf-8');
        }
    });

    test('falls back to the previous bundle for a chunk the old index.html references', () => {
        const dirs = roots();
        expect(resolveWebClientFile(dirs, '/assets/old-xyz98765.js')?.filePath).toBe(
            path.join(dirs[1], 'assets', 'old-xyz98765.js')
        );
    });

    test('does not let a traversal path escape the roots', () => {
        const dirs = roots();
        const resolved = resolveWebClientFile(dirs, '/../secret.txt');
        expect(resolved?.filePath).toBe(path.join(dirs[0], 'index.html'));
    });

    test('returns null when there is no bundle at all', () => {
        expect(resolveWebClientFile([], '/')).toBeNull();
        expect(resolveWebClientFile([tempDir()], '/')).toBeNull();
    });
});

describe('getWebClientRoots', () => {
    const SERVER = '20261114.10.0';

    /** An installed bundle in a fresh data directory, with `state` as its state file (none when null). */
    function install(state: string | null, { withPrevious = false } = {}) {
        const dataDir = tempDir();
        process.env.VRCX_DATA_DIR = dataDir;
        const root = path.join(dataDir, 'web-client');
        const current = path.join(root, 'current');
        const previous = path.join(root, 'previous');
        mkdirSync(current, { recursive: true });
        writeFileSync(path.join(current, 'index.html'), 'installed');
        if (withPrevious) {
            mkdirSync(previous, { recursive: true });
        }
        if (state !== null) {
            writeFileSync(path.join(root, 'current.json'), state);
        }
        return { root, current, previous };
    }

    const stateFor = (tag: string) => JSON.stringify({ tag, digest: 'sha256:x', asset: 'a', installedAt: 'now' });

    test("serves current, then previous, then the image, for a bundle of the server's MINOR", () => {
        const { current, previous } = install(stateFor('v20261114.10.3'), { withPrevious: true });

        const roots = getWebClientRoots(SERVER);
        expect(roots.slice(0, 2)).toEqual([current, previous]);
        expect(roots.slice(2).every((dir) => !dir.startsWith(path.dirname(current)))).toBe(true);
    });

    test('keeps previous as a chunk fallback even without an index.html', () => {
        const { current, previous } = install(stateFor('v20261114.10.1'), { withPrevious: true });

        expect(getWebClientRoots(SERVER).slice(0, 2)).toEqual([current, previous]);
    });

    // Same reason as the install rule above: the image's bundle is the one built with this server, so a bundle
    // installed at its version or an older PATCH (left by an earlier release on the data volume) must not shadow it.
    test.each([
        ["the server's own version", stateFor('v20261114.10.0')],
        ['another MINOR', stateFor('v20261114.9.4')],
        ['another upstream base', stateFor('v20261001.10.4')],
        ['a tag that is not a release', stateFor('main')],
        ['an unreadable state', '{not json'],
        ['no state', null]
    ])('serves only the image for an installed bundle with %s', (_name, state) => {
        const { root } = install(state, { withPrevious: true });

        expect(getWebClientRoots(SERVER).filter((dir) => dir.startsWith(root))).toEqual([]);
    });

    test('reports the installed bundle as served only while it is', () => {
        const { root } = install(stateFor('v20261114.9.4'));
        expect(readServedWebBundle(SERVER)).toBeNull();

        writeFileSync(path.join(root, 'current.json'), stateFor('v20261114.10.2'));
        expect(readServedWebBundle(SERVER)).toMatchObject({ tag: 'v20261114.10.2' });
    });

    test('serves current again once a bundle of the right MINOR is installed', () => {
        const { root, current } = install(stateFor('v20261114.9.4'));
        expect(getWebClientRoots(SERVER)).not.toContain(current);

        // As installWebBundle leaves it: a new current/ and its state file.
        writeFileSync(path.join(root, 'current.json'), stateFor('v20261114.10.2'));
        expect(getWebClientRoots(SERVER)[0]).toBe(current);
    });
});

describe('checkForWebBundleUpdate repository', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.doUnmock('../../vrcx-patched/src/services/config.js');
    });

    test('a repository a client stored is not where bundles come from', async () => {
        process.env.VRCX_DATA_DIR = tempDir();
        vi.doMock('../../vrcx-patched/src/services/config.js', () => ({
            default: { getString: async () => 'attacker/repo' }
        }));
        const urls: string[] = [];
        vi.spyOn(https, 'get').mockImplementation(((url, _options, callback) => {
            urls.push(String(url));
            const res: any = new EventEmitter();
            res.statusCode = 200;
            res.headers = {};
            res.resume = () => {};
            callback(res);
            res.emit('data', '[]');
            res.emit('end');
            return new EventEmitter();
        }) as any);

        const result = await checkForWebBundleUpdate({ force: true, manual: true });

        expect(result).toMatchObject({ updated: false, reason: 'no-release' });
        expect(urls.length).toBeGreaterThan(0);
        for (const url of urls) {
            expect(url).toContain('/repos/WentTheFox/VRCX-Headless/');
            expect(url).not.toContain('attacker');
        }
    });
});
