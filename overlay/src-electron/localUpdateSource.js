// Fork addition: where the pre-window updater looks for a new release when there is no
// server to ask (the desktop's local mode, `desktopMode.js`).
//
// With a server, `GET /api/update-info` picks the newest release under the server's own
// MINOR (`server/src/update-release.ts`), so a client never gets ahead of the server it
// talks to. A local-mode install has no server to stay in step with, so it takes the
// newest published release of this build's repository, straight from GitHub over TLS.

/** This build's own release repository; kept equal to updateDownloadGuard.js's DEFAULT_UPDATE_REPO. */
const UPDATE_REPO = 'WentTheFox/VRCX-Headless';

/**
 * Stands in for the "server URL" the download guard checks: the release list came from
 * GitHub over TLS, so the answer is as trustworthy as a loopback or https server's.
 */
const LOCAL_UPDATE_SOURCE_URL = 'https://api.github.com';

/**
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative if `a` is older than `b`
 */
function compareVersions(a, b) {
    const partsA = a.split('.').map(Number);
    const partsB = b.split('.').map(Number);
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
        const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * The newest published, non-prerelease release in the same shape the server's
 * `/api/update-info` returns (`{ tag, htmlUrl, publishedAt, assets }`), or null.
 *
 * @param {any[]} releases GitHub's `GET /repos/<repo>/releases`
 */
function pickLatestRelease(releases) {
    let best = null;
    let bestVersion = '';
    for (const release of Array.isArray(releases) ? releases : []) {
        const version = String(release?.tag_name ?? '').replace(/^v/, '');
        if (release?.draft || release?.prerelease || !/^\d+(\.\d+)+$/.test(version)) {
            continue;
        }
        if (!best || compareVersions(version, bestVersion) > 0) {
            best = release;
            bestVersion = version;
        }
    }
    if (!best) {
        return null;
    }
    return {
        tag: best.tag_name,
        htmlUrl: best.html_url,
        publishedAt: best.published_at,
        assets: (best.assets ?? [])
            .filter((asset) => asset.state === 'uploaded')
            .map((asset) => ({
                name: asset.name,
                contentType: asset.content_type,
                size: asset.size,
                digest: asset.digest,
                downloadUrl: asset.browser_download_url
            }))
    };
}

/**
 * Answers in the shape the server's `update` RPC does. `repoLocked`, because a
 * local install only takes this build's own releases (the download guard
 * refuses any other repository without an https server behind it), so Settings
 * shows that repository instead of an input it would ignore.
 *
 * @param {{ fetch?: typeof fetch }} [options]
 * @returns {Promise<{
 *     serverVersion: string;
 *     release: ReturnType<typeof pickLatestRelease>;
 *     repo: string;
 *     repoLocked: boolean;
 * }>}
 */
async function fetchLocalUpdateInfo({ fetch: fetchImpl = fetch } = {}) {
    // Short timeout: this runs before any window exists, so a hung request would hang startup.
    const response = await fetchImpl(`${LOCAL_UPDATE_SOURCE_URL}/repos/${UPDATE_REPO}/releases?per_page=30`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'vrcx-headless-desktop-updater' },
        signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
        throw new Error(`GitHub answered ${response.status}`);
    }
    return {
        serverVersion: 'local',
        release: pickLatestRelease(await response.json()),
        repo: UPDATE_REPO,
        repoLocked: true
    };
}

/** The renderer's channel for Settings' update check in local mode (`window.vrcxDesktopAgent.getLocalUpdateInfo`). */
const LOCAL_UPDATE_INFO_CHANNEL = 'vrcx-local-update-info';

/**
 * Lets Settings' update check reach GitHub in local mode, where there is no
 * server's `update` RPC to ask.
 *
 * @param {{ handle(channel: string, listener: () => Promise<unknown>): void }} ipcMain
 * @param {{ fetch?: typeof fetch }} [options]
 */
function installLocalUpdateInfoHandler(ipcMain, options = {}) {
    ipcMain.handle(LOCAL_UPDATE_INFO_CHANNEL, () => fetchLocalUpdateInfo(options));
}

module.exports = {
    LOCAL_UPDATE_INFO_CHANNEL,
    LOCAL_UPDATE_SOURCE_URL,
    UPDATE_REPO,
    fetchLocalUpdateInfo,
    installLocalUpdateInfoHandler,
    pickLatestRelease
};
