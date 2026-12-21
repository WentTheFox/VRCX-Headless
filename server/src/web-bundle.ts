/**
 * Server-side updater for the *web client bundle* that `serve` hands to
 * browsers (`build/html-web`, built by `pnpm run prod-web`).
 *
 * Why this exists: the versioning scheme in CLAUDE.md's §10 reserves MINOR
 * bumps for changes that need the server container itself redeployed, and
 * PATCH bumps for client-only changes. Before this module, a PATCH that
 * touched `src/**` UI only reached desktop clients (they self-update from the
 * release assets) — browser clients kept the old bundle baked into the image
 * until the operator redeployed. Since `serveWebClient()` already serves from
 * disk on every request, the bundle can instead be replaced underneath a
 * running server.
 *
 * Where it installs to: `<VRCX_DATA_DIR>/web-client/`, not the image path.
 * In the container `/data` is a volume owned by `node` (`server/Dockerfile`),
 * so an installed bundle survives a restart *and* a container recreation;
 * the image's own `build/html-web` stays the fallback and the floor.
 *
 * Which releases it accepts: only a PATCH newer than the server's own under
 * its `<vrcx-date>.<minor>` (what `getUpdateInfo()` in `update-release.ts`
 * already resolves), because that is the scheme's own definition of "no
 * server change needed". A MINOR release still means "redeploy me". For the
 * same reason an installed bundle is served only while it is a newer PATCH of
 * the server's MINOR: after a redeploy to another MINOR (or a rollback) the
 * image's bundle is served until the next check installs a matching one.
 *
 * Never the server's own version or older: the image's bundle was built with
 * the server, and a server built from unreleased code still carries the last
 * release's version, whose bundle speaks an older wire.
 *
 * Integrity: the GitHub release asset's `sha256:` digest is mandatory and
 * checked before anything is extracted or swapped into place. Extraction is
 * deliberately strict — no `..`, no absolute paths, no links or device nodes
 * — because the archive comes off the network. The swap is a directory
 * rename, and the previous bundle is kept as a fallback so a browser that
 * already loaded the old `index.html` can still fetch its old chunks.
 *
 * Triggering: no timer. `checkForWebBundleUpdate()` is called from events
 * that already happen — `GET /api/update-info` (the desktop client's own
 * pre-window updater hits it on every launch and server switch), the `update`
 * RPC's manual retry, and once at `serve` startup — plus the
 * `update-web-bundle` CLI command. `getUpdateInfo()`'s 30-minute cache keeps
 * the GitHub API hits bounded. `VRCX_WEB_BUNDLE_UPDATE=0` disables the
 * automatic path entirely (the CLI still works).
 */
import { createHash } from 'node:crypto';
import {
    createWriteStream,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { buildServerVersion, readForkVersion, readVersion, repoRoot } from './globals.ts';
import { log } from './log.ts';
import { resolveAppDataDirectory } from './paths.ts';
import { getUpdateInfo } from './update-release.ts';

/** Release asset published by `.github/workflows/desktop-release.yaml`. */
export const WEB_BUNDLE_ASSET_PREFIX = 'VRCX-Headless-Web_';
const WEB_BUNDLE_ASSET_SUFFIX = '.tar.gz';

const WEB_BUNDLE_DIR_NAME = 'web-client';
const STATE_FILE_NAME = 'current.json';
const BUNDLED_WEB_CLIENT_DIR = path.join(repoRoot, 'build', 'html-web');

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 4096;
const MAX_REDIRECTS = 5;
const USER_AGENT = 'vrcx-headless-web-bundle';

/**
 * @returns `<VRCX_DATA_DIR>/web-client`
 */
export function webBundleRoot(): string {
    return path.join(resolveAppDataDirectory(), WEB_BUNDLE_DIR_NAME);
}

/**
 * Automatic installs are on by default (matching the desktop client's own
 * fork-updater behaviour); `VRCX_WEB_BUNDLE_UPDATE=0` turns them off without
 * disabling the explicit `update-web-bundle` command.
 */
export function isWebBundleAutoUpdateEnabled(): boolean {
    return process.env.VRCX_WEB_BUNDLE_UPDATE !== '0';
}

/**
 * The installed bundle's metadata, or `null` when nothing has been installed
 * (or the directory it points at vanished — e.g. a wiped volume).
 */
export function readInstalledWebBundle(): { tag: string; digest: string; asset: string; installedAt: string } | null {
    const statePath = path.join(webBundleRoot(), STATE_FILE_NAME);
    if (!existsSync(path.join(webBundleRoot(), 'current', 'index.html'))) {
        return null;
    }
    try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        if (parsed && typeof parsed.tag === 'string' && parsed.tag.length > 0) {
            return parsed;
        }
    } catch {
        // Unreadable state with a real bundle on disk: treat it as
        // "installed, version unknown", which re-installs on the next check.
    }
    return null;
}

let serverVersionCache: string | null = null;

/** This server's version, read once: its files do not change while it runs. */
function runningServerVersion(): string {
    serverVersionCache ??= buildServerVersion(readForkVersion(), readVersion());
    return serverVersionCache;
}

/** The last decision of {@link isInstalledBundleServable}, for the state file as it was then. */
let servableCache: { key: string; servable: boolean } | null = null;

/**
 * Whether the installed bundle is a newer PATCH of this server's MAJOR.MINOR.
 * A bundle of another MINOR (one left from before a redeploy, or the server
 * rolled back underneath it) may call RPC methods or expect stream frames
 * this server does not have; until the next update check replaces it, the
 * image's own bundle is served. So is the image's bundle in place of one at
 * the server's own PATCH or older, which is built from the same code or older:
 * a server built from unreleased code keeps the last release's version, and
 * that release's bundle, left on the data volume, read every setting wrongly.
 * An unreadable state counts as a mismatch.
 *
 * Asked on every request, so the answer is kept until the state file changes.
 *
 * @param serverVersion `buildServerVersion()`, e.g. `20261114.10.0`
 */
function isInstalledBundleServable(serverVersion: string): boolean {
    const statePath = path.join(webBundleRoot(), STATE_FILE_NAME);
    let stamp = 'missing';
    try {
        const stat = statSync(statePath);
        stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
        // No state file: the bundle's version is unknown.
    }
    const key = `${statePath}|${stamp}|${serverVersion}`;
    if (servableCache?.key === key) {
        return servableCache.servable;
    }
    const tag = readInstalledWebBundle()?.tag ?? null;
    const installed = tag === null ? null : parseForkTag(tag);
    const server = parseForkTag(serverVersion);
    const servable =
        !!installed &&
        !!server &&
        installed.major === server.major &&
        installed.minor === server.minor &&
        installed.patch > server.patch;
    if (!servable && existsSync(path.join(webBundleRoot(), 'current'))) {
        log.info(
            `Not serving the installed web client (${tag ?? 'version unknown'}): it is not a newer release for this server's ${serverVersion}. Serving the image's until an update replaces it.`
        );
    }
    servableCache = { key, servable };
    return servable;
}

/**
 * The installed bundle's metadata when it is the one being served, else
 * `null`: nothing installed, or a bundle of another MINOR skipped for the
 * image's own. What `/api/update-info` reports as `webClient`.
 *
 * @param serverVersion This server's version, from `server/VERSION` and `vrcx-patched/Version` when left out
 */
export function readServedWebBundle(serverVersion = runningServerVersion()): ReturnType<typeof readInstalledWebBundle> {
    return isInstalledBundleServable(serverVersion) ? readInstalledWebBundle() : null;
}

/**
 * Directories `serveWebClient()` searches, in order: the installed bundle,
 * the previous bundle (still needed by a browser that loaded the old
 * `index.html` a moment before the swap), then the one baked into the image.
 * The first two only when the installed bundle is of this server's MINOR;
 * `previous/` belongs to the same line, so it goes with `current/`.
 *
 * @param serverVersion This server's version, from `server/VERSION` and `vrcx-patched/Version` when left out
 */
export function getWebClientRoots(serverVersion = runningServerVersion()): string[] {
    const roots = [];
    if (isInstalledBundleServable(serverVersion)) {
        for (const name of ['current', 'previous']) {
            const dir = path.join(webBundleRoot(), name);
            // `previous` has no index.html requirement of its own: it is only a
            // fallback for chunks, and a half-purged leftover must not hide a
            // working `current/`.
            if (existsSync(dir)) {
                roots.push(dir);
            }
        }
    }
    if (existsSync(path.join(BUNDLED_WEB_CLIENT_DIR, 'index.html'))) {
        roots.push(BUNDLED_WEB_CLIENT_DIR);
    }
    return roots;
}

/**
 * @param digest GitHub's `asset.digest` (e.g. `sha256:<64 hex>`)
 * @returns The lower-case hex digest
 */
export function parseSha256Digest(digest: unknown, assetName: string): string {
    const match = typeof digest === 'string' ? digest.match(/^sha256:([0-9a-f]{64})$/) : null;
    if (!match) {
        throw new Error(
            `Release asset ${assetName} has no usable sha256 digest (got ${JSON.stringify(digest)}); refusing to install it unverified.`
        );
    }
    return match[1];
}

export function selectWebBundleAsset(
    release: { assets?: { name: string }[] } | null
): { name: string; digest?: string; downloadUrl?: string; size?: number } | null {
    const assets = release?.assets;
    if (!Array.isArray(assets)) {
        return null;
    }
    return (
        assets.find(
            (asset) =>
                typeof asset?.name === 'string' &&
                asset.name.startsWith(WEB_BUNDLE_ASSET_PREFIX) &&
                asset.name.endsWith(WEB_BUNDLE_ASSET_SUFFIX)
        ) ?? null
    );
}

/**
 * @param tag E.g. `v20261114.10.1`, with or without the `v`
 */
export function parseForkTag(tag: string): { major: number; minor: number; patch: number } | null {
    const match = typeof tag === 'string' ? tag.match(/^v?(\d{8})\.(\d+)\.(\d+)$/) : null;
    if (!match) {
        return null;
    }
    return {
        major: Number.parseInt(match[1], 10),
        minor: Number.parseInt(match[2], 10),
        patch: Number.parseInt(match[3], 10)
    };
}

/**
 * Mirrors `update-release.ts`'s "same MAJOR.MINOR, highest PATCH" rule, and
 * additionally refuses the server's own PATCH or older, which the image's
 * bundle already is (see {@link isInstalledBundleServable}), and anything
 * older than what is already installed, so a rollback of the GitHub release
 * cannot silently downgrade a running bundle.
 *
 * @param serverVersion `buildServerVersion()`, e.g. `20261114.10.0`
 */
export function shouldApplyWebBundle(
    release: { tag?: string } | null,
    installed: { tag?: string } | null,
    serverVersion: string
): boolean {
    const target = parseForkTag(release?.tag);
    const server = parseForkTag(serverVersion);
    if (!target || !server) {
        return false;
    }
    if (target.major !== server.major || target.minor !== server.minor || target.patch <= server.patch) {
        return false;
    }
    const current = parseForkTag(installed?.tag);
    if (!current) {
        return true;
    }
    if (current.major !== target.major || current.minor !== target.minor) {
        // A bundle left over from an earlier MINOR (before a redeploy).
        return true;
    }
    return target.patch > current.patch;
}

/**
 * @returns NUL-terminated (or full) UTF-8 field
 */
function tarString(buffer: Buffer, offset: number, length: number): string {
    const slice = buffer.subarray(offset, offset + length);
    const nul = slice.indexOf(0);
    return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function tarOctal(header: Buffer, offset: number, length: number): number {
    const raw = tarString(header, offset, length).trim();
    return raw ? Number.parseInt(raw, 8) : 0;
}

/**
 * PAX extended header records: `<length> <key>=<value>\n`, where `<length>`
 * counts the whole record including itself.
 */
function parsePaxRecords(data: Buffer): Record<string, string> {
    const records = {};
    let offset = 0;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space === -1) {
            break;
        }
        const length = Number.parseInt(data.subarray(offset, space).toString('latin1'), 10);
        if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) {
            break;
        }
        const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
        const equals = record.indexOf('=');
        if (equals > 0) {
            records[record.slice(0, equals)] = record.slice(equals + 1);
        }
        offset += length;
    }
    return records;
}

/**
 * Rejects anything that could land outside the extraction directory, plus
 * backslashes (never produced by the CI tar, and an escape vector on Windows).
 *
 * @returns The normalized, relative path
 */
function normalizeEntryName(name: string): string {
    if (name.includes('\0') || name.includes('\\')) {
        throw new Error(`Refusing archive entry with an unexpected character: ${JSON.stringify(name)}`);
    }
    const trimmed = name.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (trimmed === '' || trimmed === '.') {
        return '';
    }
    if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
        throw new Error(`Refusing absolute archive entry: ${name}`);
    }
    for (const segment of trimmed.split('/')) {
        if (segment === '' || segment === '.' || segment === '..') {
            throw new Error(`Refusing archive entry that escapes the bundle: ${name}`);
        }
    }
    return trimmed;
}

/**
 * Extracts a `.tar.gz` built by CI into `destDir`, refusing links, devices
 * and any path that would escape it.
 *
 * @param destDir Must already exist
 * @returns Relative paths written
 */
export function extractTarGz(archivePath: string, destDir: string): string[] {
    const buffer = gunzipSync(readFileSync(archivePath), {
        maxOutputLength: MAX_EXTRACTED_BYTES
    });
    const root = path.resolve(destDir);
    const written = [];
    let offset = 0;
    let entries = 0;
    let sawEndOfArchive = false;
    let pendingName: string | null = null;
    let pendingSize: number | null = null;

    while (offset + 512 <= buffer.length) {
        const header = buffer.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) {
            sawEndOfArchive = true;
            break;
        }
        entries += 1;
        if (entries > MAX_ARCHIVE_ENTRIES) {
            throw new Error(`Refusing archive with more than ${MAX_ARCHIVE_ENTRIES} entries`);
        }

        const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
        const nameField = tarString(header, 0, 100);
        const prefixField = tarString(header, 345, 155);
        const isUstar = tarString(header, 257, 6).startsWith('ustar');
        const headerSize = tarOctal(header, 124, 12);
        const headerEnd = offset + 512 + headerSize;
        if (headerEnd > buffer.length) {
            throw new Error('Refusing truncated archive entry');
        }
        const headerData = buffer.subarray(offset + 512, headerEnd);

        if (type === 'x' || type === 'X') {
            const records = parsePaxRecords(headerData);
            if (typeof records.path === 'string') {
                pendingName = records.path;
            }
            if (typeof records.size === 'string') {
                const parsed = Number.parseInt(records.size, 10);
                if (Number.isFinite(parsed)) {
                    pendingSize = parsed;
                }
            }
            offset += 512 + Math.ceil(headerSize / 512) * 512;
            continue;
        }
        if (type === 'g' || type === 'K') {
            offset += 512 + Math.ceil(headerSize / 512) * 512;
            continue;
        }
        if (type === 'L') {
            pendingName = headerData.toString('utf8').replace(/\0+$/, '');
            offset += 512 + Math.ceil(headerSize / 512) * 512;
            continue;
        }

        const size = pendingSize ?? headerSize;
        const dataEnd = offset + 512 + size;
        if (dataEnd > buffer.length) {
            throw new Error('Refusing truncated archive entry');
        }
        const data = buffer.subarray(offset + 512, dataEnd);
        const rawName = pendingName ?? (isUstar && prefixField ? `${prefixField}/${nameField}` : nameField);
        pendingName = null;
        pendingSize = null;
        const relative = normalizeEntryName(rawName);

        if (relative !== '') {
            const target = path.resolve(root, relative);
            if (target !== root && !target.startsWith(root + path.sep)) {
                throw new Error(`Refusing archive entry that escapes the bundle: ${rawName}`);
            }
            if (type === '5') {
                mkdirSync(target, { recursive: true });
            } else if (type === '0') {
                mkdirSync(path.dirname(target), { recursive: true });
                writeFileSync(target, data, { mode: 0o644 });
                written.push(relative);
            } else {
                throw new Error(
                    `Refusing archive entry of unsupported type '${type}' (only regular files and directories are allowed): ${rawName}`
                );
            }
        }

        offset = offset + 512 + Math.ceil(size / 512) * 512;
    }

    if (!sawEndOfArchive) {
        throw new Error('Refusing truncated archive (missing end-of-archive marker)');
    }
    return written;
}

function downloadToFile(
    url: string,
    destPath: string,
    {
        expectedSha256,
        maxBytes = MAX_ARCHIVE_BYTES,
        redirectsLeft = MAX_REDIRECTS
    }: { expectedSha256: string; maxBytes?: number; redirectsLeft?: number }
): Promise<{ bytes: number }> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error: Error) => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        };
        const succeed = (value: { bytes: number }) => {
            if (!settled) {
                settled = true;
                resolve(value);
            }
        };

        const req = https.get(
            url,
            {
                headers: {
                    'User-Agent': USER_AGENT,
                    Accept: 'application/octet-stream'
                }
            },
            (res) => {
                const status = res.statusCode ?? 0;
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    if (redirectsLeft <= 0) {
                        fail(new Error(`Too many redirects downloading ${url}`));
                        return;
                    }
                    downloadToFile(new URL(res.headers.location, url).toString(), destPath, {
                        expectedSha256,
                        maxBytes,
                        redirectsLeft: redirectsLeft - 1
                    }).then(succeed, fail);
                    return;
                }
                if (status !== 200) {
                    res.resume();
                    fail(new Error(`Downloading ${url} returned HTTP ${status}`));
                    return;
                }
                const declared = Number(res.headers['content-length'] ?? 0);
                if (declared > maxBytes) {
                    res.destroy();
                    fail(new Error(`Web bundle archive is larger than ${maxBytes} bytes`));
                    return;
                }
                const hash = createHash('sha256');
                const out = createWriteStream(destPath, { mode: 0o600 });
                let received = 0;
                res.on('data', (chunk) => {
                    received += chunk.length;
                    if (received > maxBytes) {
                        res.destroy(new Error(`Web bundle archive is larger than ${maxBytes} bytes`));
                        return;
                    }
                    hash.update(chunk);
                    out.write(chunk);
                });
                res.on('error', (error) => {
                    out.destroy();
                    fail(error);
                });
                res.on('end', () => {
                    out.end(() => {
                        const actual = hash.digest('hex');
                        if (actual !== expectedSha256) {
                            fail(
                                new Error(
                                    `Web bundle archive failed its sha256 check (expected ${expectedSha256}, got ${actual})`
                                )
                            );
                            return;
                        }
                        succeed({ bytes: received });
                    });
                });
                out.on('error', fail);
            }
        );
        req.setTimeout(60_000, () => {
            req.destroy(new Error(`Timed out downloading ${url}`));
        });
        req.on('error', fail);
    });
}

/**
 * Downloads, verifies and swaps in the given release's web bundle.
 */
export async function installWebBundleAsset(release: {
    tag: string;
    assets?: { name: string; digest?: string; downloadUrl: string; size?: number }[];
}): Promise<{ tag: string; digest: string; asset: string; installedAt: string }> {
    const asset = selectWebBundleAsset(release);
    if (!asset) {
        throw new Error(`Release ${release.tag} has no ${WEB_BUNDLE_ASSET_PREFIX}*${WEB_BUNDLE_ASSET_SUFFIX} asset`);
    }
    if (typeof asset.downloadUrl !== 'string' || asset.downloadUrl.length === 0) {
        throw new Error(`Release asset ${asset.name} has no download URL`);
    }
    const sha256 = parseSha256Digest(asset.digest, asset.name);

    const root = webBundleRoot();
    mkdirSync(root, { recursive: true });
    const staging = path.join(root, `staging-${process.pid}-${Date.now()}`);
    mkdirSync(staging, { recursive: true });
    try {
        const archivePath = path.join(staging, 'bundle.tar.gz');
        await downloadToFile(asset.downloadUrl, archivePath, { expectedSha256: sha256 });

        const extracted = path.join(staging, 'bundle');
        mkdirSync(extracted, { recursive: true });
        const files = extractTarGz(archivePath, extracted);
        if (files.length === 0) {
            throw new Error('Web bundle archive contained no files');
        }
        if (!existsSync(path.join(extracted, 'index.html'))) {
            throw new Error('Web bundle archive has no index.html at its root');
        }

        // Keep the old bundle reachable for browsers that loaded its
        // index.html just before the swap, then rename the new one into
        // place — a single rename, so no request ever sees a partial tree.
        const current = path.join(root, 'current');
        const previous = path.join(root, 'previous');
        rmSync(previous, { recursive: true, force: true });
        if (existsSync(current)) {
            renameSync(current, previous);
        }
        renameSync(extracted, current);

        const state = {
            tag: release.tag,
            digest: `sha256:${sha256}`,
            asset: asset.name,
            installedAt: new Date().toISOString()
        };
        writeFileSync(path.join(root, STATE_FILE_NAME), `${JSON.stringify(state, null, 4)}\n`);
        return state;
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
}

let inFlight: Promise<Record<string, any>> | null = null;

/**
 * @param [options] `manual` (the CLI)
 *   ignores `VRCX_WEB_BUNDLE_UPDATE=0`; `force` bypasses the stale update
 *   check cache.
 * @returns A short result object, also used by the CLI
 */
export function checkForWebBundleUpdate({
    force = false,
    manual = false
}: { force?: boolean; manual?: boolean } = {}): Promise<Record<string, any>> {
    if (!manual && !isWebBundleAutoUpdateEnabled()) {
        return Promise.resolve({ updated: false, reason: 'disabled' });
    }
    if (inFlight !== null) {
        return inFlight;
    }
    inFlight = checkForWebBundleUpdateInner({ force }).finally(() => {
        inFlight = null;
    });
    return inFlight;
}

async function checkForWebBundleUpdateInner({ force }: { force: boolean }): Promise<Record<string, any>> {
    const info = await getUpdateInfo({ force });
    if (!info.release) {
        return { updated: false, reason: 'no-release', serverVersion: info.serverVersion };
    }
    const installed = readInstalledWebBundle();
    if (!shouldApplyWebBundle(info.release, installed, info.serverVersion)) {
        return {
            updated: false,
            reason: installed?.tag === info.release.tag ? 'current' : 'not-newer',
            serverVersion: info.serverVersion,
            release: info.release.tag,
            installed: installed?.tag ?? null
        };
    }

    const state = await installWebBundleAsset(info.release);
    log.info('Installed a newer web client bundle', {
        tag: state.tag,
        asset: state.asset
    });
    return {
        updated: true,
        serverVersion: info.serverVersion,
        release: info.release.tag,
        installed: state.tag,
        asset: state.asset,
        digest: state.digest
    };
}
