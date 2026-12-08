/**
 * `server/src/web-bundle.js` and the web-client half of `http-server.js`: the
 * release-asset version gate, the digest check, the archive extraction rules
 * (the archive comes off the network, so every escape/oddity case matters),
 * and which directory a request resolves to once a bundle has been installed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, test } from 'vitest';

import { resolveWebClientFile } from '../src/http-server.js';
import {
    extractTarGz,
    getWebClientRoots,
    parseForkTag,
    parseSha256Digest,
    selectWebBundleAsset,
    shouldApplyWebBundle
} from '../src/web-bundle.js';

/** @type {string[]} */
let tempDirs = [];

/** @returns {string} */
function tempDir() {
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
 *
 * @param {{ name: string; size: number; type?: string; prefix?: string }} entry
 * @returns {Buffer}
 */
function tarHeader({ name, size, type = '0', prefix = '' }) {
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

/**
 * @param {{ name: string; data?: string; type?: string; prefix?: string }[]} entries
 * @returns {Buffer}
 */
function makeTar(entries) {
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
 * @param {string} key
 * @param {string} value
 * @returns {string} One PAX extended-header record
 */
function paxRecord(key, value) {
    const body = ` ${key}=${value}\n`;
    let size = Buffer.byteLength(body) + 2;
    while (Buffer.byteLength(`${size}`) + Buffer.byteLength(body) !== size) {
        size = Buffer.byteLength(`${size}`) + Buffer.byteLength(body);
    }
    return `${size}${body}`;
}

/**
 * @param {Buffer} tar
 * @returns {string} Path to a written `.tar.gz`
 */
function writeArchive(tar) {
    const archivePath = path.join(tempDir(), 'bundle.tar.gz');
    writeFileSync(archivePath, gzipSync(tar));
    return archivePath;
}

/**
 * @param {Buffer} tar
 * @returns {{ dir: string; files: string[] }}
 */
function extract(tar) {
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
        // Nothing installed yet: the server's own release seeds the data dir,
        // which is also how a fresh volume starts out.
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.0' }, null, server)).toBe(true);
        expect(shouldApplyWebBundle({ tag: 'v20261114.11.1' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261115.10.1' }, null, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.9.9' }, null, server)).toBe(false);
    });

    test('never downgrades an installed bundle', () => {
        const server = '20261114.10.0';
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, { tag: 'v20261114.10.1' }, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.1' }, { tag: 'v20261114.10.2' }, server)).toBe(false);
        expect(shouldApplyWebBundle({ tag: 'v20261114.10.3' }, { tag: 'v20261114.10.2' }, server)).toBe(true);
        // A bundle from before a MINOR redeploy is replaced even if its
        // PATCH number is higher (10.9 -> 11.0 is a real server change).
        expect(shouldApplyWebBundle({ tag: 'v20261114.11.0' }, { tag: 'v20261114.10.9' }, '20261114.11.0')).toBe(true);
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
     * @returns {string[]} Current dir, then the previous dir
     */
    function roots() {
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
    test('prefers an installed bundle over the image\u2019s build', () => {
        const dataDir = tempDir();
        process.env.VRCX_DATA_DIR = dataDir;
        const current = path.join(dataDir, 'web-client', 'current');
        mkdirSync(current, { recursive: true });
        writeFileSync(path.join(current, 'index.html'), 'installed');

        expect(getWebClientRoots()[0]).toBe(current);
    });

    test('keeps previous as a chunk fallback even without an index.html', () => {
        const dataDir = tempDir();
        process.env.VRCX_DATA_DIR = dataDir;
        const current = path.join(dataDir, 'web-client', 'current');
        const previous = path.join(dataDir, 'web-client', 'previous');
        mkdirSync(current, { recursive: true });
        mkdirSync(previous, { recursive: true });
        writeFileSync(path.join(current, 'index.html'), 'installed');

        const roots = getWebClientRoots();
        expect(roots.slice(0, 2)).toEqual([current, previous]);
    });
});
